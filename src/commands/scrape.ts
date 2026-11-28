import pLimit from "p-limit";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { Fetcher } from "../core/fetcher.js";
import type { FetchResult } from "../core/fetcher.js";
import type { BrowserFetcher } from "../core/browser-fetcher.js";
import { RobotsPolicy } from "../core/robots.js";
import { discoverSitemapUrls } from "../core/sitemap.js";
import { normalizeUrl, isCrawlableUrl } from "../core/url.js";
import { sha256 } from "../utils/hash.js";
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
  skipDiscovery?: boolean;
  cacheDir?: string;
  delayMs?: number;
  workers?: number;
};

export type ScrapeCoreOptions = {
  maxPages?: number;
  concurrency?: number;
  browser?: boolean;
  skipDiscovery?: boolean;
  cacheDir?: string;
  delayMs?: number;
  baseUrl?: string;
  snapshotPath?: string;
  quiet?: boolean;
};

export type ScrapeCoreResult = {
  products: Map<string, ProductRecord>;
  failures: Map<string, string>;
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
 * Shared crawl core: fetches the given seed URLs (BFS with classification),
 * extracts products, retries failures. Used by the single-process scrape,
 * the worker subcommand, and the multi-process worker fleet.
 */
export async function scrapeCore(
  seedUrls: string[],
  origin: string,
  options: ScrapeCoreOptions,
): Promise<ScrapeCoreResult> {
  const baseUrl = options.baseUrl ?? origin;
  const maxPages = Math.max(1, options.maxPages ?? 1000);
  const concurrency = Math.max(
    1,
    options.concurrency ?? Number(process.env.CRAWLER_CONCURRENCY ?? 3),
  );
  if (options.delayMs !== undefined) {
    process.env.CRAWLER_DELAY_MS = String(options.delayMs);
  }
  const limit = pLimit(concurrency);
  const fetcher = new Fetcher();
  const robots = new RobotsPolicy();
  await robots.load(origin);

  // Optional browser-backed fetching for sites that challenge plain HTTP.
  let browserFetcher: BrowserFetcher | undefined;
  if (options.browser) {
    const { BrowserFetcher } = await import("../core/browser-fetcher.js");
    browserFetcher = new BrowserFetcher();
    if (!options.quiet) {
      console.log("🖥  browser mode: using system Chrome/Edge for requests");
    }
  }

  // Optional on-disk HTML cache: re-runs skip the network entirely.
  const cacheDir = options.cacheDir ? join(options.cacheDir) : undefined;
  if (cacheDir) await mkdir(cacheDir, { recursive: true });
  const getHtml = async (url: string): Promise<FetchResult> => {
    const cachedPath = cacheDir
      ? join(cacheDir, `${sha256(url)}.html`)
      : undefined;
    if (cachedPath) {
      try {
        const html = await readFile(cachedPath, "utf8");
        return {
          url,
          status: 200,
          contentType: "text/html; charset=utf-8",
          html,
          headers: {},
        };
      } catch {
        /* cache miss */
      }
    }
    const result = browserFetcher
      ? await browserFetcher.get(url)
      : await fetcher.get(url);
    if (cachedPath && result.html) {
      await writeFile(cachedPath, result.html).catch(() => undefined);
    }
    return result;
  };

  const seeds = seedUrls;
  const productQueue: string[] = [];
  const discoveryQueue: string[] = [];
  const queued = new Set<string>();
  const enqueue = (input: string) => {
    try {
      const normalized = normalizeUrl(input, baseUrl);
      if (isCrawlableUrl(normalized, origin) && !queued.has(normalized)) {
        queued.add(normalized);
        const classification =
          selectAdapter(normalized, []).classifyUrl?.(normalized) ?? "product";
        if (classification === "product") productQueue.push(normalized);
        else if (classification === "discovery" && !options.skipDiscovery)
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
    if (!options.snapshotPath) return;
    await writeFile(
      options.snapshotPath,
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
      // Accept products found on discovery-classified pages when they carry
      // strong signals (price/sku/barcode/brand) — URL classifiers are
      // heuristics and must not discard real product data.
      const strongSignals =
        product !== undefined &&
        (product.price !== undefined ||
          Boolean(product.sku || product.barcode || product.brand));
      if (product && (classification !== "discovery" || strongSignals)) {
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
    if (!options.quiet) {
      process.stdout.write(
        `\r   scraped ${processed} page(s), found ${products.size} product(s), ${failures.size} failed`,
      );
    }
  }
  if (!options.quiet) process.stdout.write("\n");

  // Slow/protected sites often succeed on a later attempt — retry failures
  // with a cooling-off pause between rounds.
  for (let round = 1; round <= 3 && failures.size > 0; round++) {
    const retryUrls = [...failures.keys()];
    if (!options.quiet) {
      console.log(`↻ retry round ${round}: ${retryUrls.length} page(s)`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5000 * round));
    for (let i = 0; i < retryUrls.length; i += concurrency) {
      await runBatch(retryUrls.slice(i, i + concurrency));
      if (!options.quiet) {
        process.stdout.write(
          `\r   retried ${Math.min(i + concurrency, retryUrls.length)}/${retryUrls.length}, found ${products.size} product(s), ${failures.size} failed`,
        );
      }
    }
    if (!options.quiet) process.stdout.write("\n");
    await snapshot();
  }

  if (browserFetcher) await browserFetcher.close();
  return { products, failures };
}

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

  // Discover seed URLs from the sitemap(s). When browser mode is on and the
  // plain-HTTP sitemap fetch is challenged, probe through the browser.
  let sitemapSeedUrls: string[] = [];
  try {
    sitemapSeedUrls = await discoverSitemapUrls(origin);
  } catch {
    /* ignore */
  }
  if (sitemapSeedUrls.length === 0 && options.browser) {
    console.log("↻ sitemap via browser");
    const { BrowserFetcher } = await import("../core/browser-fetcher.js");
    const probe = new BrowserFetcher();
    try {
      sitemapSeedUrls = await discoverSitemapUrlsViaBrowser(origin, probe);
    } finally {
      await probe.close();
    }
  }
  const seeds = [startUrl, ...sitemapSeedUrls];

  let products: Map<string, ProductRecord>;
  let failures = new Map<string, string>();
  if (options.workers && options.workers > 1) {
    ({ products, failures } = await runWorkerFleet(seeds, origin, options));
  } else {
    ({ products, failures } = await scrapeCore(seeds, origin, {
      maxPages: options.maxPages,
      concurrency: options.concurrency,
      browser: options.browser,
      skipDiscovery: options.skipDiscovery,
      cacheDir: options.cacheDir,
      delayMs: options.delayMs,
      snapshotPath: `${options.outputPath}.partial.json`,
    }));
  }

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

/**
 * Multi-process fleet: shards seed URLs across N child processes so N
 * crawlers genuinely run at the same time (each with its own event loop and
 * connection pool). Workers write JSON result files that are merged here.
 */
async function runWorkerFleet(
  seeds: string[],
  origin: string,
  options: ScrapeOptions,
): Promise<ScrapeCoreResult> {
  const workerCount = Math.max(
    1,
    Math.min(options.workers ?? 1, Math.max(seeds.length, 1)),
  );
  console.log(
    `⚙  spawning ${workerCount} worker process(es) for ${seeds.length} seed URL(s)`,
  );

  const shards: string[][] = Array.from({ length: workerCount }, () => []);
  seeds.forEach((url, index) => shards[index % workerCount].push(url));

  const tempDir = options.cacheDir ?? tmpdir();
  await mkdir(tempDir, { recursive: true });
  const runId = `${process.pid}-${Date.now()}`;

  const entryTs = fileURLToPath(new URL("../index.ts", import.meta.url));
  const entryJs = fileURLToPath(new URL("../index.js", import.meta.url));
  const entry = existsSync(entryTs) ? entryTs : entryJs;

  const jobs = shards.map(async (shard, index) => {
    const urlsFile = join(tempDir, `.siteharvest-shard-${runId}-${index}.urls`);
    const outFile = join(tempDir, `.siteharvest-shard-${runId}-${index}.json`);
    await writeFile(urlsFile, shard.join("\n"));

    const args = [
      ...(entry.endsWith(".ts") ? ["--import", "tsx"] : []),
      entry,
      "scrape-worker",
      urlsFile,
      outFile,
      "--origin",
      origin,
      "--concurrency",
      String(options.concurrency ?? 1),
      "--max-pages",
      String(options.maxPages ?? 1000),
    ];
    if (options.browser) args.push("--browser");
    if (options.skipDiscovery) args.push("--skip-discovery");
    if (options.cacheDir) args.push("--cache", options.cacheDir);
    if (options.delayMs !== undefined)
      args.push("--delay", String(options.delayMs));

    const child = spawn(process.execPath, args, {
      stdio: ["ignore", "ignore", "inherit"],
    });
    const exitCode = await new Promise<number | null>((resolveExit) => {
      child.on("exit", resolveExit);
    });
    if (exitCode !== 0) {
      console.log(`  ⚠ worker ${index + 1} exited with code ${exitCode}`);
    }
    try {
      return JSON.parse(await readFile(outFile, "utf8")) as ProductRecord[];
    } catch {
      return [];
    } finally {
      await rm(urlsFile, { force: true }).catch(() => undefined);
      await rm(outFile, { force: true }).catch(() => undefined);
    }
  });

  const workerResults = await Promise.all(jobs);
  const products = new Map<string, ProductRecord>();
  for (const records of workerResults) {
    for (const product of records) {
      const key = normalizeUrl(product.canonicalUrl);
      if (!products.has(key)) products.set(key, product);
    }
  }
  console.log(`✓ workers finished: ${products.size} product(s) collected`);
  return { products, failures: new Map() };
}

/**
 * Worker entrypoint: reads a URL list file, runs the shared scrape core, and
 * writes the extracted products as JSON for the parent process to merge.
 */
export async function scrapeWorkerCommand(
  urlsFile: string,
  outFile: string,
  origin: string,
  options: ScrapeCoreOptions,
): Promise<void> {
  const seedUrls = (await readFile(urlsFile, "utf8"))
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const { products } = await scrapeCore(seedUrls, origin, {
    ...options,
    quiet: true,
  });
  await writeFile(outFile, JSON.stringify([...products.values()], null, 2));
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
