import pLimit from "p-limit";
import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { Fetcher } from "../core/fetcher.js";
import type { BrowserFetcher } from "../core/browser-fetcher.js";
import { RobotsPolicy } from "../core/robots.js";
import { discoverSitemapUrls } from "../core/sitemap.js";
import { normalizeUrl, isCrawlableUrl } from "../core/url.js";
import { detectTechnologies } from "../detectors/tech.js";
import { extractGeneric } from "../extractors/generic.js";
import { selectAdapter } from "../adapters/registry.js";
import { toSql } from "./export.js";
import type { ProductRecord } from "../types/domain.js";

export type ScrapeOptions = {
  outputPath: string;
  tableName: string;
  maxPages?: number;
  concurrency?: number;
  browser?: boolean;
};

type ScrapeRow = {
  id: string;
  source_id: string;
  canonical_url: string;
  name: string;
  brand: string | null;
  description: string | null;
  sku: string | null;
  barcode: string | null;
  price: number | null;
  currency: string | null;
  availability: string | null;
  manufacturer: string | null;
  form: string | null;
  package_size: string | null;
  image_urls: string[];
  attributes: Record<string, unknown>;
  created_at: string;
  updated_at: string;
};

/**
 * Offline one-shot scrape: give it ONE link, it discovers product pages via
 * the sitemap + link crawling, extracts every product with the standard
 * pipeline, and writes portable SQL INSERT statements — no Supabase needed.
 */
export async function scrapeCommand(
  startUrl: string,
  options: ScrapeOptions,
): Promise<void> {
  const origin = new URL(startUrl).origin;
  const maxPages = Math.max(1, options.maxPages ?? 1000);
  const concurrency = Math.max(
    1,
    options.concurrency ?? Number(process.env.CRAWLER_CONCURRENCY ?? 3),
  );
  const limit = pLimit(concurrency);
  const fetcher = new Fetcher();
  const robots = new RobotsPolicy();
  await robots.load(origin);

  // Optional browser-backed fetching for sites that challenge plain HTTP.
  let browserFetcher: BrowserFetcher | undefined;
  if (options.browser) {
    const { BrowserFetcher } = await import("../core/browser-fetcher.js");
    browserFetcher = new BrowserFetcher();
    console.log("🖥  browser mode: using system Chrome/Edge for requests");
  }
  const getHtml = (url: string) =>
    browserFetcher ? browserFetcher.get(url) : fetcher.get(url);

  // Seed with the given link plus everything advertised in the sitemap(s).
  let sitemapSeedUrls: string[] = [];
  try {
    sitemapSeedUrls = await discoverSitemapUrls(origin);
  } catch {
    /* ignore */
  }
  if (sitemapSeedUrls.length === 0 && browserFetcher) {
    console.log("↻ sitemap via browser");
    sitemapSeedUrls = await discoverSitemapUrlsViaBrowser(
      origin,
      browserFetcher,
    );
  }
  const seeds = [startUrl, ...sitemapSeedUrls];
  const productQueue: string[] = [];
  const discoveryQueue: string[] = [];
  const queued = new Set<string>();
  const enqueue = (input: string) => {
    try {
      const normalized = normalizeUrl(input, startUrl);
      if (isCrawlableUrl(normalized, origin) && !queued.has(normalized)) {
        queued.add(normalized);
        const classification =
          selectAdapter(normalized, []).classifyUrl?.(normalized) ?? "product";
        if (classification === "product") productQueue.push(normalized);
        else if (classification === "discovery")
          discoveryQueue.push(normalized);
      }
    } catch {
      /* ignore invalid seed */
    }
  };
  for (const seed of seeds) enqueue(seed);

  const products = new Map<string, ProductRecord>();
  const failures = new Map<string, string>();
  let processed = 0;

  // Keep a partial snapshot so interrupted runs don't lose collected data.
  const snapshot = async (): Promise<void> => {
    await writeFile(
      `${options.outputPath}.partial.json`,
      JSON.stringify([...products.values()], null, 2),
    ).catch(() => undefined);
  };

  const processUrl = async (url: string) => {
    try {
      if (!robots.isAllowed(url)) return;
      const result = await getHtml(url);
      failures.delete(url);
      if (
        !result.contentType.includes("text/html") &&
        !result.contentType.includes("application/xhtml")
      )
        return;

      // Bot-protection challenge pages return HTTP 200 but no real content.
      // Treat them as failures so they get retried after a delay.
      if (
        result.html.includes("_dgjsc") ||
        result.html.includes("JavaScript is required") ||
        result.html.includes("Just a moment")
      ) {
        if (!failures.has(url)) failures.set(url, "Bot challenge page");
        return;
      }

      const technologies = detectTechnologies(result.html, result.headers);
      const page = extractGeneric(result.url, result.html, technologies);
      const pageAdapter = selectAdapter(result.url, page.technologies);
      let product = page.product;
      if (product && pageAdapter.refineProduct) {
        product = await pageAdapter.refineProduct(product, page);
      }
      const classification = pageAdapter.classifyUrl?.(page.url) ?? "product";
      if (product && classification !== "discovery") {
        const key = normalizeUrl(product.canonicalUrl ?? page.url);
        if (!products.has(key)) products.set(key, product);
      }

      for (const next of pageAdapter.discoverUrls(page)) {
        enqueue(next);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!failures.has(url)) failures.set(url, message);
    }
  };

  const runBatch = async (urls: string[]): Promise<void> => {
    await Promise.all(urls.map((url) => limit(() => processUrl(url))));
  };

  const nextUrl = () => productQueue.shift() ?? discoveryQueue.shift();
  while (processed < maxPages) {
    const batch: string[] = [];
    while (batch.length < concurrency) {
      const url = nextUrl();
      if (!url) break;
      batch.push(url);
    }
    await snapshot();
    if (batch.length === 0) break;
    await runBatch(batch);
    processed += batch.length;
    process.stdout.write(
      `\r   scraped ${processed} page(s), found ${products.size} product(s), ${failures.size} failed`,
    );
  }
  process.stdout.write("\n");

  // Slow/protected sites often succeed on a later attempt — retry failures
  // with a cooling-off pause between rounds.
  for (let round = 1; round <= 3 && failures.size > 0; round++) {
    const retryUrls = [...failures.keys()];
    console.log(`↻ retry round ${round}: ${retryUrls.length} page(s)`);
    await new Promise((resolve) => setTimeout(resolve, 5000 * round));
    for (let i = 0; i < retryUrls.length; i += concurrency) {
      await runBatch(retryUrls.slice(i, i + concurrency));
      process.stdout.write(
        `\r   retried ${Math.min(i + concurrency, retryUrls.length)}/${retryUrls.length}, found ${products.size} product(s), ${failures.size} failed`,
      );
    }
    process.stdout.write("\n");
    await snapshot();
  }

  if (browserFetcher) await browserFetcher.close();

  if (products.size === 0) {
    console.log(
      "✗ No products extracted. Existing output (if any) was left unchanged.",
    );
    return;
  }

  const sourceId = randomUUID();
  const now = new Date().toISOString();
  const rows: ScrapeRow[] = [...products.values()].map((p) => ({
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

  const sql = toSql(rows, options.tableName);
  await writeFile(options.outputPath, sql);
  await rm(`${options.outputPath}.partial.json`, { force: true });
  console.log(
    `✓ Wrote ${rows.length} product(s) as SQL INSERTs into "${options.tableName}" → ${options.outputPath}`,
  );
  if (failures.size > 0) {
    console.log(
      `  ⚠ ${failures.size} page(s) could not be fetched and were skipped.`,
    );
    for (const [failedUrl, message] of [...failures.entries()].slice(0, 5)) {
      console.log(`    - ${failedUrl}: ${message.slice(0, 120)}`);
    }
  }
}

async function discoverSitemapUrlsViaBrowser(
  origin: string,
  fetcher: BrowserFetcher,
): Promise<string[]> {
  const candidates = [
    "/wp-sitemap.xml",
    "/product-sitemap.xml",
    "/sitemap.xml",
    "/sitemap_index.xml",
  ];
  const parseLocs = (xml: string): string[] =>
    [...xml.matchAll(/<loc>([^<]+)<\/loc>/gi)].map((match) => match[1].trim());
  const urls = new Set<string>();
  for (const path of candidates) {
    try {
      const result = await fetcher.get(new URL(path, origin).toString());
      const xml = result.html;
      if (xml.includes("<sitemapindex")) {
        for (const child of parseLocs(xml)) {
          try {
            const childResult = await fetcher.get(child);
            if (!childResult.html.includes("<sitemapindex")) {
              for (const url of parseLocs(childResult.html)) urls.add(url);
            }
          } catch {
            /* ignore child sitemap */
          }
        }
      } else {
        for (const url of parseLocs(xml)) urls.add(url);
      }
    } catch {
      /* ignore unreachable candidate */
    }
  }
  return [...urls];
}
