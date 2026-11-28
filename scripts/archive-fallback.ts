/**
 * Wayback fallback: extracts venitacoffee.com products from web.archive.org
 * snapshots while the live site blocks this IP. Writes product.sql.
 */
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import pLimit from "p-limit";
import { extractGeneric } from "../src/extractors/generic.js";
import { selectAdapter } from "../src/adapters/registry.js";
import { toSql } from "../src/commands/export.js";
import type { ProductRecord } from "../src/types/domain.js";

const SITEMAP_FILE = "_venita_psm.xml";
const OUT_FILE = "product.sql";
const TABLE = "venita_products";
const CONCURRENCY = 3;

const xml = readFileSync(SITEMAP_FILE, "utf8");
const productUrls = [
  ...xml.matchAll(/<loc>([^<]+)<\/loc>/gi),
]
  .map((match) => match[1].trim())
  .filter((url) => url.includes("/product/"));
console.log(`→ ${productUrls.length} product URLs in saved sitemap`);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Wayback rewrites canonical/image URLs to web.archive.org/web/<ts>[/im_]/<url>.
// Strip the prefix back to the original site URL.
const dearchive = (value: string): string => {
  const match = value.match(
    /web\.archive\.org\/web\/\d+(?:im_|js_|cs_)?\/(https?:\/\/.+)$/i,
  );
  return match ? match[1] : value;
};

async function fetchSnapshot(url: string): Promise<string | undefined> {
  const attempts: Array<() => Promise<string | undefined>> = [
    async () => {
      const api = `https://archive.org/wayback/available?url=${encodeURIComponent(url)}`;
      const response = await fetch(api, {
        headers: { "user-agent": "Mozilla/5.0 siteharvest-fallback" },
      });
      if (!response.ok) return undefined;
      const payload = (await response.json()) as {
        archived_snapshots?: { closest?: { url?: string } };
      };
      const snapshot = payload.archived_snapshots?.closest?.url;
      return snapshot
        ? fetchHtml(snapshot.replace(/^http:\/\//, "https://"))
        : undefined;
    },
    // Direct redirect to the latest snapshot — catches pages the
    // availability API misses.
    async () => fetchHtml(`https://web.archive.org/web/0/${url}`),
  ];

  for (const attempt of attempts) {
    for (let retry = 0; retry < 2; retry++) {
      try {
        const html = await attempt();
        if (html) return html;
      } catch {
        /* retry */
      }
      await sleep(1000);
    }
  }
  return undefined;
}

async function fetchHtml(snapshotUrl: string): Promise<string | undefined> {
  try {
    const response = await fetch(snapshotUrl, {
      redirect: "follow",
      headers: { "user-agent": "Mozilla/5.0 siteharvest-fallback" },
      signal: AbortSignal.timeout(60000),
    });
    return response.ok ? await response.text() : undefined;
  } catch {
    return undefined;
  }
}

const limit = pLimit(CONCURRENCY);
const products = new Map<string, ProductRecord>();
let done = 0;
let missing = 0;

await Promise.all(
  productUrls.map((url) =>
    limit(async () => {
      await sleep(300);
      try {
        const html = await fetchSnapshot(url);
        if (!html) {
          missing++;
          done++;
          return;
        }
        const page = extractGeneric(url, html, []);
        const adapter = selectAdapter(url, []);
        let product = page.product;
        if (product && adapter.refineProduct) {
          product = await adapter.refineProduct(product, page);
        }
        if (product) {
          product.canonicalUrl = dearchive(product.canonicalUrl);
          product.imageUrls = product.imageUrls.map(dearchive);
          product.attributes = {
            ...product.attributes,
            archived_from: "web.archive.org",
          };
          const key = product.canonicalUrl;
          if (!products.has(key)) products.set(key, product);
        }
      } catch {
        missing++;
      }
      done++;
      if (done % 25 === 0 || done === productUrls.length) {
        process.stdout.write(
          `\r   ${done}/${productUrls.length} pages, ${products.size} products, ${missing} unavailable`,
        );
      }
    }),
  ),
);
process.stdout.write("\n");

if (products.size === 0) {
  console.log("✗ No products could be recovered from the archive.");
  process.exit(1);
}

const sourceId = randomUUID();
const now = new Date().toISOString();
const rows = [...products.values()].map((p) => ({
  id: randomUUID(),
  source_id: sourceId,
  canonical_url: p.canonicalUrl,
  name: p.name,
  brand: p.brand ?? null,
  description: p.description ?? null,
  sku: p.sku ?? null,
  barcode: p.barcode ?? null,
  price: p.price ?? null,
  currency: p.currency ?? null,
  availability: p.availability ?? null,
  manufacturer: p.manufacturer ?? null,
  form: p.form ?? null,
  package_size: p.packageSize ?? null,
  image_urls: p.imageUrls,
  attributes: p.attributes,
  created_at: now,
  updated_at: now,
}));

const sql = toSql(rows, TABLE);
writeFileSync(OUT_FILE, sql);
console.log(
  `✓ Wrote ${rows.length} product(s) (from web.archive.org snapshots) as SQL INSERTs into "${TABLE}" → ${OUT_FILE}`,
);
console.log(
  `  ⚠ ${missing} product page(s) have no archived snapshot. Prices/availability reflect the snapshot date, not today.`,
);
