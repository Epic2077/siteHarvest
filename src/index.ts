#!/usr/bin/env node
import "dotenv/config";
import { Command } from "commander";
import { detectCommand } from "./commands/detect.js";
import { dbInitCommand } from "./commands/db.js";
import { crawlCommand } from "./commands/crawl.js";
import { exportCommand, resolveExportFormat } from "./commands/export.js";
import { inspectCommand } from "./commands/inspect.js";
import { scrapeCommand, scrapeWorkerCommand } from "./commands/scrape.js";
import { fixCommandCli } from "./commands/fix.js";
import { dedupeCategoriesCli } from "./commands/dedupe-categories.js";
import { fixCategoriesCli } from "./commands/fix-categories.js";

const program = new Command();
program
  .name("siteharvest")
  .description(
    "Discover, normalize and persist website catalog data for developers and AI systems.",
  )
  .version("0.1.0");

program
  .command("detect <url>")
  .description(
    "Detect likely technologies used by a website (framework, CMS, ecommerce, analytics, etc.)",
  )
  .action(detectCommand);

program
  .command("db:init")
  .description(
    "Create/update the SiteHarvest schema in a Supabase Postgres database (run migrations).",
  )
  .action(dbInitCommand);

program
  .command("inspect <url>")
  .description(
    "Inspect a URL: show detected technology, selected adapter, and extracted structured data (products, categories, ingredients) without writing to the database.",
  )
  .action(inspectCommand);

program
  .command("crawl [options] <url>")
  .description(
    "Crawl a same-origin website and persist discovered pages/products to Supabase.",
  )
  .option("--max-pages <number>", "Maximum pages to crawl", "100")
  .option("--resume <crawl-id>", "Resume an existing crawl run")
  .option(
    "--concurrency <number>",
    "Maximum simultaneous fetches",
    process.env.CRAWLER_CONCURRENCY ?? "3",
  )
  .option(
    "--batch-size <number>",
    "Queue claim and transaction batch size",
    process.env.CRAWLER_FLUSH_BATCH ?? "20",
  )
  .option(
    "--store-raw-html",
    "Store raw HTML in the pages table (enables re-processing later)",
    false,
  )
  .option(
    "--product-only",
    "Only crawl product-detail and catalog pages (skip blog, about, etc.)",
    false,
  )
  .action((url, options) =>
    crawlCommand(
      url,
      Number(options.maxPages),
      options.resume,
      Number(options.concurrency),
      Number(options.batchSize),
      options.storeRawHtml,
      options.productOnly,
    ),
  );

program
  .command("scrape <url>")
  .description(
    "Offline one-shot scrape: extract every product from a site into a SQL (or JSON) file without Supabase.",
  )
  .option("--out <path>", "Output file", "products.sql")
  .option("--table <name>", "Destination table name for SQL output", "products")
  .option("--max-pages <number>", "Maximum pages to process", "1000")
  .option(
    "--concurrency <number>",
    "Maximum simultaneous fetches",
    process.env.CRAWLER_CONCURRENCY ?? "3",
  )
  .option(
    "--browser",
    "Fetch pages through a real browser (system Chrome/Edge) to bypass JS bot challenges",
    false,
  )
  .option(
    "--skip-discovery",
    "Only fetch product pages (skip category/blog/listing pages entirely)",
    false,
  )
  .option("--cache <dir>", "Cache fetched HTML on disk for instant re-runs")
  .option(
    "--delay <ms>",
    "Delay between requests in ms (default: CRAWLER_DELAY_MS or 250)",
  )
  .option(
    "--workers <number>",
    "Split the crawl across N child processes crawling simultaneously",
  )
  .action((url, options) =>
    scrapeCommand(url, {
      outputPath: options.out,
      tableName: options.table,
      maxPages: Number(options.maxPages),
      concurrency: Number(options.concurrency),
      browser: options.browser,
      skipDiscovery: options.skipDiscovery,
      cacheDir: options.cache,
      delayMs: options.delay !== undefined ? Number(options.delay) : undefined,
      workers:
        options.workers !== undefined ? Number(options.workers) : undefined,
    }),
  );

program
  .command("scrape-worker <urls-file> <out-file>")
  .description(
    "Internal worker for `scrape --workers`: reads a URL list, writes extracted products as JSON.",
  )
  .requiredOption("--origin <url>", "Site origin")
  .option(
    "--concurrency <number>",
    "Simultaneous fetches",
    process.env.CRAWLER_CONCURRENCY ?? "1",
  )
  .option("--max-pages <number>", "Maximum pages to process", "1000")
  .option("--browser", "Fetch through a real browser", false)
  .option("--skip-discovery", "Only fetch product pages", false)
  .option("--cache <dir>", "HTML cache directory")
  .option("--delay <ms>", "Delay between requests")
  .action((urlsFile, outFile, opts) =>
    scrapeWorkerCommand(urlsFile, outFile, opts.origin, {
      concurrency: Number(opts.concurrency),
      maxPages: Number(opts.maxPages),
      browser: opts.browser,
      skipDiscovery: opts.skipDiscovery,
      cacheDir: opts.cache,
      delayMs: opts.delay !== undefined ? Number(opts.delay) : undefined,
    }),
  );

program
  .command("export <output>")
  .description(
    "Export normalized products as JSON or SQL INSERT statements for another database.",
  )
  .option("--limit <number>", "Maximum products to export", "1000")
  .option(
    "--format <json|sql>",
    "Output format (default: inferred from the output file extension)",
    "auto",
  )
  .option(
    "--table <name>",
    "Destination table name for SQL output (prompts when omitted)",
  )
  .option(
    "--columns <list>",
    "Comma-separated destination columns for SQL output (default: all SiteHarvest columns)",
  )
  .action((output, options) =>
    exportCommand(
      output,
      Number(options.limit),
      resolveExportFormat(output, options.format),
      options.table,
      options.columns,
    ),
  );

fixCommandCli(program);
dedupeCategoriesCli(program);
fixCategoriesCli(program);

await program.parseAsync();
