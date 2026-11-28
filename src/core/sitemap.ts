/**
 * Sitemap discovery — fetches robots.txt Sitemap directives and XML sitemaps
 * to seed the crawl queue without doing a full BFS pre-scan.
 */

export async function discoverSitemapUrls(origin: string): Promise<string[]> {
  const urls: string[] = [];
  const sitemapUrls = await findSitemapUrls(origin);

  for (const sitemapUrl of sitemapUrls) {
    const parsed = await parseSitemap(sitemapUrl);
    urls.push(...parsed);
  }

  return [...new Set(urls)];
}

/**
 * Find sitemap URLs from:
 *  1. robots.txt Sitemap: directives
 *  2. Common sitemap locations (/sitemap.xml, /wp-sitemap.xml, /sitemap_index.xml, /product-sitemap.xml)
 * Any individual location that fails is ignored.
 */
async function findSitemapUrls(origin: string): Promise<string[]> {
  const urls = new Set<string>();

  try {
    const res = await fetch(new URL("/robots.txt", origin), {
      headers: {
        "user-agent": process.env.CRAWLER_USER_AGENT ?? "SiteHarvestBot/0.1",
      },
    });
    if (res.ok) {
      const text = await res.text();
      for (const raw of text.split(/\r?\n/)) {
        const line = raw.split("#")[0].trim();
        const [key, ...rest] = line.split(":");
        if (!key) continue;
        const value = rest.join(":").trim();
        if (key.toLowerCase() === "sitemap" && value) urls.add(value);
      }
    }
  } catch {
    // robots.txt failure is non-fatal
  }

  for (const path of [
    "/sitemap.xml",
    "/wp-sitemap.xml",
    "/sitemap_index.xml",
    "/product-sitemap.xml",
  ]) {
    urls.add(new URL(path, origin).toString());
  }

  return [...urls];
}

/**
 * Parse an XML sitemap (or sitemap index) and return page URLs.
 * Handles both <url><loc> and <sitemap><loc> (recursive index).
 */
async function parseSitemap(sitemapUrl: string): Promise<string[]> {
  try {
    const res = await fetch(sitemapUrl, {
      headers: {
        "user-agent": process.env.CRAWLER_USER_AGENT ?? "SiteHarvestBot/0.1",
        accept: "application/xml,text/xml,*/*",
      },
    });
    if (!res.ok) return [];

    const xml = await res.text();
    const urls: string[] = [];

    // Detect sitemap index (contains <sitemap><loc>... entries);
    // fetch child sitemaps in parallel for speed.
    const sitemapRefs = xml.match(/<sitemap>[\s\S]*?<loc>([^<]+)<\/loc>/gi);
    if (sitemapRefs) {
      const nested = await Promise.all(
        sitemapRefs.map(async (ref) => {
          const loc = ref.match(/<loc>([^<]+)<\/loc>/i)?.[1];
          return loc ? parseSitemap(loc.trim()) : [];
        }),
      );
      return nested.flat();
    }

    // Regular sitemap: extract <url><loc> entries
    const locs = xml.match(/<loc>([^<]+)<\/loc>/gi);
    if (locs) {
      for (const match of locs) {
        const loc = match.match(/<loc>([^<]+)<\/loc>/i)?.[1];
        if (loc) urls.push(loc.trim());
      }
    }

    return urls;
  } catch {
    return [];
  }
}
