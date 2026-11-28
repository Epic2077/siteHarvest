# SiteHarvest

Discover, normalize, and persist website catalog data for developers and AI systems.

SiteHarvest crawls websites, extracts structured product data (including ingredients, categories, and breadcrumbs), and stores everything in a normalized PostgreSQL schema on Supabase.

## Quick Start

```bash
# 1. Install dependencies
npm install

# 2. Configure environment
cp .env.example .env
# Edit .env: set SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY
# (and SUPABASE_ACCESS_TOKEN if you want `db:init` to auto-run migrations)

# 3. Create the schema in your Supabase project
npm run dev -- db:init

# 4. Give it ONE link — it crawls, extracts products, and persists to Supabase
npm run dev -- crawl https://your-store.example.com --product-only --store-raw-html --max-pages 500

# 5. Pull normalized products back out as JSON
npm run dev -- export products.json --limit 1000
```

That's it: one link in, normalized products in your Supabase project (`products`, `categories`, `ingredients`, `product_categories`, `product_ingredients` tables).

> **`db:init` without a Management API token**: open your Supabase Dashboard → SQL Editor and paste the contents of `supabase/migrations/*.sql` in order. No token needed.

## How product detection works

The generic extractor handles any website without configuration:

- **JSON-LD**: a single `Product` node is extracted (name, brand, SKU, barcode, price, currency, availability, images, description).
- **Microdata**: `itemtype="Product"` markup (`itemprop="price"`, `itemprop="sku"`, …) is used as a fallback.
- **Meta tags**: `og:type=product`, `product:price:amount`, `og:image`, etc.
- **Breadcrumbs**: DOM breadcrumbs or JSON-LD `BreadcrumbList` (including inside `@graph`).
- **Listing-page guard**: pages embedding multiple `Product` nodes or an `ItemList` are treated as catalogs, so no phantom products are persisted.
- **URL classification**: `--product-only` filters out blogs, cart, account pages etc. per adapter (the built-in generic classifier covers common `/products/`, `/collections/`, `/search` patterns). Add a site adapter in `src/adapters/` for perfect results on a specific store.

## Commands

| Command                                   | Description                                                                                |
| ----------------------------------------- | ------------------------------------------------------------------------------------------ |
| `detect <url>`                            | Detect technologies used by a website (framework, CMS, ecommerce, analytics, etc.)         |
| `db:init`                                 | Create/update the SiteHarvest schema in Supabase (runs migrations)                         |
| `inspect <url>`                           | Inspect a URL: show detected technology, adapter, and extracted data without writing to DB |
| `scrape [options] <url>`                  | Offline one-shot scrape: one link in, SQL/JSON file out (no Supabase needed)               |
| `crawl [options] <url>`                   | Crawl a same-origin website and persist pages/products                                     |
| `export [options] <output>`               | Export normalized products as JSON or SQL `INSERT`s (asks for destination table name)      |
| `fix [options] <crawl-id>`                | Re-process crawled pages to extract missing products/ingredients/categories                |
| `dedupe-categories [options] <source-id>` | Deduplicate exact duplicate categories, preserving links                                   |
| `fix-categories <source-id>`              | One-time fix: merge duplicate categories by name, add unique constraint                    |

### Scrape Options

```bash
# One link in, portable SQL out (no Supabase required)
siteharvest scrape https://example.com/shop --out product.sql --table my_products

# For sites that challenge plain HTTP clients (418 pages, JS walls):
siteharvest scrape https://example.com/shop --out product.sql --browser
```

- `--out <path>`: Output file (default: `products.sql`)
- `--table <name>`: Destination table name for the generated SQL (default: `products`)
- `--max-pages`: Maximum pages to process (default: 1000)
- `--concurrency`: Simultaneous fetches (default: 3)
- `--workers <n>`: Split the crawl across n child processes crawling in parallel
- `--skip-discovery`: Only fetch product pages (skip category/blog/listing pages entirely)
- `--cache <dir>`: Cache fetched HTML on disk for instant re-runs
- `--delay <ms>`: Delay between requests
- `--browser`: Fetch through a real system Chrome/Edge via Playwright to bypass bot challenges. Failed pages are retried in cooling-off rounds, and a `.partial.json` snapshot is kept so interrupted runs don't lose data.

> Be gentle: some sites (WAF/CDN) IP-ban aggressive crawlers. Use `--concurrency 1` and raise `CRAWLER_DELAY_MS` for protected sites.

## Performance: scrape a whole site in minutes

The pipeline is network-bound, so speed = more parallel requests + fewer fetches + fewer waits. On a VM with good uplink, a few hundred product pages finish in **1–3 minutes**:

```bash
# Fast mode: sitemap-only, no delay, 20 parallel fetches, disk cache for re-runs
CRAWLER_RETRIES=1 siteharvest scrape https://example.com/shop \
  --out product.sql --table products \
  --skip-discovery --concurrency 20 --delay 0 --cache .cache/example
```

What each knob does:

- `--skip-discovery`: only product URLs (from sitemap + links) are fetched — category/blog/listing pages are never requested. This is the single biggest win (venita: ~190 fetches instead of ~400).
- `--concurrency 20`: parallel HTTP connections. Raise until the site starts rate-limiting; 10–25 is usually safe for plain HTTP.
- `--workers 30`: spawn **30 separate crawler processes** crawling at the same time (each with its own event loop and connection pool). URL shards are split automatically and results merged. Combine with `--concurrency 1` so total load = workers × concurrency.
- `--delay 0`: removes the polite inter-request pause (`CRAWLER_DELAY_MS=0`).
- `--cache <dir>`: raw HTML is cached on disk keyed by URL — a second run over the same site takes seconds and never hits the network.
- `CRAWLER_RETRIES=1`: fewer retry attempts on errors.
- `--browser`: only when the site challenges plain HTTP (418/JS walls). Browser fetching is ~10× slower; combine with `--skip-discovery` and a modest `--concurrency` (3–6) so the shared browser stays stable. It always retries challenged pages automatically.

Sitemap child sitemaps are now fetched in parallel, and the generic extractor is pure in-memory Cheerio parsing (negligible cost).

> Watch out for WAFs: very high concurrency can get your IP banned for a while (some sites, e.g. venitacoffee.com, react after a few hundred rapid requests). Start moderate and ramp up.

### Crawl Options

```bash
siteharvest crawl https://example.com \
  --max-pages 1000 \
  --concurrency 5 \
  --batch-size 20 \
  --store-raw-html \
  --product-only
```

- `--max-pages`: Maximum pages to crawl (default: 100)
- `--resume <crawl-id>`: Resume an existing crawl
- `--concurrency`: Simultaneous fetches (default: 3)
- `--batch-size`: Queue claim batch size (default: 20)
- `--store-raw-html`: Store raw HTML for later re-processing (recommended)
- `--product-only`: Only crawl product-detail and catalog pages

### Fix Options

```bash
siteharvest fix <crawl-id> \
  --max-pages 500 \
  --batch-size 100 \
  --refetch
```

- `--refetch`: Re-fetch pages that lack stored raw HTML (slow but thorough)
- `--batch-size`: Pages per batch to avoid timeouts (default: 100)

### Dedupe Categories Options

```bash
# Exact duplicates only (same name + same source_url)
siteharvest dedupe-categories <source-id> --dry-run

# Also merge by name only (collapses breadcrumb hierarchy - use carefully)
siteharvest dedupe-categories <source-id> --by-name-only --dry-run
```

## Data Model

```
sources
  └── crawls
        └── crawl_urls (queue with leasing)
              └── pages
                    ├── products
                    │     ├── product_categories (M:N)
                    │     │     └── categories (breadcrumb hierarchy)
                    │     └── product_ingredients (M:N)
                    │           └── ingredients
```

Key features:

- **Durable queue**: Atomic claim with `FOR UPDATE SKIP LOCKED`, lease-based processing, retry with exponential backoff
- **Transactional batch writes**: `persist_crawl_batch` RPC persists pages, products, categories, ingredients in one transaction
- **Normalized categories**: Breadcrumb hierarchy stored once per unique name, shared across products
- **Partitioned content**: Pages stored with metadata, JSON-LD, tables, lists, and semantic sections

## Environment Variables

```env
SUPABASE_URL=https://your-project.supabase.co
SUPABASE_SERVICE_ROLE_KEY=your-service-role-key
SUPABASE_ACCESS_TOKEN=your-personal-access-token  # For db:init via Management API

# Optional crawler tuning
CRAWLER_CONCURRENCY=3
CRAWLER_FLUSH_BATCH=20
```

## Extending with Adapters

Add site-specific extraction logic in `src/adapters/`:

```typescript
// src/adapters/mysite.ts
export const mysiteAdapter: SiteAdapter = {
  name: "mysite",
  matches: (url) => url.includes("mysite.com"),
  discoverUrls: (page) => page.links,
  classifyUrl: (url) => "product" | "discovery" | "reject",
  refineProduct: async (product, page) => {
    // Enhance product with site-specific data
    return enhancedProduct;
  },
};
```

Register in `src/adapters/registry.ts`.

## Export Format

The `export` command writes either JSON or portable SQL `INSERT` statements:

```bash
# JSON (default; inferred from the .json extension)
siteharvest export products.json --limit 1000

# SQL INSERTs — handy for migrating into another Postgres/Supabase project
siteharvest export products.sql --format sql --table catalog_items

# Different target schemas: ask for a subset of columns too
siteharvest export products.sql --format sql --table items --columns "id,name,price,image_urls"
```

- `--format sql` (or any `.sql` output path) emits chunked multi-row `INSERT`s with proper quoting/escaping (`NULL`, numbers, and JSON columns included).
- `--table` names the destination table. **When omitted, the CLI asks for it interactively** — different projects may use different table names, so this is asked rather than assumed.
- `--columns` lets you map to a target schema with different column names/subsets.
- JSON export: normalized product objects as documented below.

```json
{
  "products": [
    {
      "id": "uuid",
      "canonical_url": "https://...",
      "name": "Product Name",
      "brand": "Brand",
      "description": "...",
      "price": 29.99,
      "currency": "USD",
      "availability": "InStock",
      "images": ["https://..."],
      "categories": ["Category", "Subcategory"],
      "ingredients": [{ "name": "Ingredient", "amount": 10, "unit": "mg" }],
      "attributes": { "custom": "data" }
    }
  ]
}
```

## License

MIT
