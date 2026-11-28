import * as cheerio from "cheerio";
import type {
  CategoryRecord,
  ExtractedPage,
  IngredientRecord,
  PagePartition,
  ProductRecord,
} from "../types/domain.js";

const absolute = (
  value: string | undefined,
  base: string,
): string | undefined => {
  if (!value) return undefined;
  try {
    return new URL(value, base).toString();
  } catch {
    return undefined;
  }
};

function clean(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  let text: string;
  if (typeof value === "string") {
    text = value;
  } else if (typeof value === "number" || typeof value === "boolean") {
    // JSON-LD often emits sku/gtin/price as numbers or booleans.
    text = String(value);
  } else {
    return undefined;
  }
  const v = text.replace(/\s+/g, " ").trim();
  return v || undefined;
}

function jsonLd($: cheerio.CheerioAPI): unknown[] {
  const result: unknown[] = [];
  $('script[type="application/ld+json"]').each((_, el) => {
    try {
      const parsed = JSON.parse($(el).contents().text());
      if (Array.isArray(parsed)) result.push(...parsed);
      else result.push(parsed);
    } catch {
      /* malformed JSON-LD is ignored */
    }
  });
  return result;
}

function extractPartitions(
  $: cheerio.CheerioAPI,
  url: string,
): { partitions: PagePartition[]; textContent?: string } {
  const partitions: PagePartition[] = [];
  let order = 0;
  const metadata = {
    url,
    title: clean($("title").text()),
    description: clean($('meta[name="description"]').attr("content")),
    language: clean($("html").attr("lang")),
    canonicalUrl: absolute($('link[rel="canonical"]').attr("href"), url),
    openGraph: Object.fromEntries(
      $('meta[property^="og:"]')
        .toArray()
        .flatMap((el): [string, string][] => {
          const property = $(el).attr("property");
          const content = clean($(el).attr("content"));
          return property && content ? [[property, content]] : [];
        }),
    ),
  };
  partitions.push({ type: "metadata", order: order++, data: metadata });

  for (const node of jsonLd($))
    partitions.push({ type: "json-ld", order: order++, data: node });

  $("table").each((_, table) => {
    const rows = $(table)
      .find("tr")
      .map((__, row) =>
        $(row)
          .find("th,td")
          .map((___, cell) => clean($(cell).text()))
          .get()
          .filter(Boolean),
      )
      .get()
      .filter((row) => row.length > 0);
    if (rows.length)
      partitions.push({
        type: "table",
        order: order++,
        heading: clean($(table).find("caption").first().text()),
        data: { headers: rows[0], rows: rows.slice(1) },
      });
  });

  $("main, article")
    .find("ul,ol")
    .each((_, list) => {
      const items = $(list)
        .children("li")
        .map((__, item) => clean($(item).text()))
        .get()
        .filter(Boolean);
      if (items.length >= 2)
        partitions.push({ type: "list", order: order++, data: items });
    });

  const contentRoot = $("main").first().length
    ? $("main").first()
    : $("article").first().length
      ? $("article").first()
      : $("body");
  contentRoot
    .find("script,style,noscript,svg,form,nav,footer,header,aside")
    .remove();
  const headings = contentRoot.find("h1,h2,h3,h4,h5,h6").toArray();
  for (let index = 0; index < headings.length; index++) {
    const heading = headings[index];
    const level = Number(heading.tagName.slice(1));
    const pieces: string[] = [];
    let node = $(heading).next();
    while (node.length && !/^h[1-6]$/i.test(node[0]?.tagName ?? "")) {
      const value = clean(node.text());
      if (value) pieces.push(value);
      node = node.next();
    }
    const text = clean(pieces.join(" "));
    if (text)
      partitions.push({
        type: "section",
        order: order++,
        heading: clean($(heading).text()),
        text,
        data: { level },
      });
  }

  const textContent = clean(contentRoot.text());
  if (
    !partitions.some((partition) => partition.type === "section") &&
    textContent
  ) {
    partitions.push({
      type: "section",
      order: order++,
      heading: clean($("h1").first().text()),
      text: textContent,
    });
  }
  return { partitions, textContent };
}

const nodeTypes = (node: unknown): string[] => {
  if (!node || typeof node !== "object") return [];
  const type = (node as Record<string, any>)["@type"];
  if (Array.isArray(type)) return type.map(String);
  return type ? [String(type)] : [];
};

function productNodes(nodes: unknown[]): Record<string, any>[] {
  const found: Record<string, any>[] = [];
  const walk = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    const obj = node as Record<string, any>;
    if (nodeTypes(obj).includes("Product")) found.push(obj);
    if (Array.isArray(obj["@graph"])) obj["@graph"].forEach(walk);
  };
  nodes.forEach(walk);
  return found;
}

function hasType(nodes: unknown[], type: string): boolean {
  for (const node of nodes) {
    if (!node || typeof node !== "object") continue;
    const obj = node as Record<string, any>;
    if (nodeTypes(obj).includes(type)) return true;
    if (Array.isArray(obj["@graph"]) && hasType(obj["@graph"], type))
      return true;
  }
  return false;
}

function breadcrumbsFromJsonLd(nodes: unknown[]): string[] {
  const walk = (nodes: unknown[]): string[] => {
    for (const node of nodes) {
      if (!node || typeof node !== "object") continue;
      const obj = node as Record<string, any>;
      if (nodeTypes(obj).includes("BreadcrumbList")) {
        const elements = obj["itemListElement"];
        if (Array.isArray(elements)) {
          const crumbs = elements
            .map((element): string | undefined => {
              if (!element || typeof element !== "object") return undefined;
              const el = element as Record<string, any>;
              const item = el.item as Record<string, any> | undefined;
              return clean(
                typeof item?.name === "string" ? item.name : el.name,
              );
            })
            .filter(Boolean) as string[];
          if (crumbs.length) return crumbs;
        }
      }
      if (Array.isArray(obj["@graph"])) {
        const found = walk(obj["@graph"]);
        if (found.length) return found;
      }
    }
    return [];
  };
  return walk(nodes);
}

function parsePrice(value: string | number | undefined): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value === "number")
    return Number.isFinite(value) ? value : undefined;
  // Convert Persian/Arabic digits to Latin before parsing.
  const digits = String(value)
    .replace(/[۰-۹]/g, (digit) => String("۰۱۲۳۴۵۶۷۸۹".indexOf(digit)))
    .replace(/[٠-٩]/g, (digit) => String("٠١٢٣٤٥٦٧٨٩".indexOf(digit)));
  const cleaned = digits.replace(/[^\d.,\-]/g, "");
  if (!cleaned) return undefined;
  let normalized = cleaned;
  const hasComma = cleaned.includes(",");
  const hasDot = cleaned.includes(".");
  if (hasComma && hasDot) {
    normalized =
      cleaned.lastIndexOf(",") > cleaned.lastIndexOf(".")
        ? cleaned.replace(/\./g, "").replace(",", ".")
        : cleaned.replace(/,/g, "");
  } else if (hasComma) {
    // "19,99" is a decimal comma; "1,234,567" is thousands separators.
    normalized = /,\d{1,2}$/.test(cleaned)
      ? cleaned.replace(",", ".")
      : cleaned.replace(/,/g, "");
  }
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function breadcrumbs($: cheerio.CheerioAPI): string[] {
  const selectors = [
    '[aria-label*="breadcrumb" i] a',
    ".breadcrumb a",
    ".breadcrumbs a",
    'nav[aria-label*="breadcrumb" i] a',
    '[itemtype*="BreadcrumbList"] [itemprop="name"]',
  ];
  for (const selector of selectors) {
    const values = $(selector)
      .map((_, el) => clean($(el).text()))
      .get()
      .filter(Boolean) as string[];
    if (values.length) return [...new Set(values)];
  }
  return [];
}

function productFromPage(
  $: cheerio.CheerioAPI,
  url: string,
  crumbs: string[],
  ld: Record<string, any> | undefined,
): ProductRecord | undefined {
  const itemRoot = $('[itemtype*="Product"]').first();
  const micro = (property: string): string | undefined => {
    const element = itemRoot.find(`[itemprop="${property}"]`).first();
    return clean(element.attr("content")) ?? clean(element.text()) ?? undefined;
  };

  const name =
    clean(ld?.name) ??
    micro("name") ??
    clean($('meta[property="og:title"]').attr("content")) ??
    clean($("h1").first().text());
  if (!name) return undefined;

  const description =
    clean(ld?.description) ??
    micro("description") ??
    clean($('meta[name="description"]').attr("content"));

  // JSON-LD images can be plain URL strings or ImageObject objects
  // ({ url, contentUrl }); support both.
  const imageUrlFrom = (x: unknown): string | undefined => {
    if (typeof x === "string") return x;
    if (x && typeof x === "object") {
      const obj = x as Record<string, any>;
      if (typeof obj.url === "string") return obj.url;
      if (typeof obj.contentUrl === "string") return obj.contentUrl;
    }
    return undefined;
  };
  const ldImages = (Array.isArray(ld?.image) ? ld.image : [ld?.image])
    .map((x) => absolute(imageUrlFrom(x), url))
    .filter(Boolean) as string[];
  const microImageElement = itemRoot.find('[itemprop="image"]').first();
  const microImage =
    clean(microImageElement.attr("content")) ??
    absolute(microImageElement.attr("src"), url) ??
    absolute(microImageElement.find("img").first().attr("src"), url);
  const ogImage = absolute($('meta[property="og:image"]').attr("content"), url);
  // WooCommerce gallery images
  const galleryImages = $(
    ".woocommerce-product-gallery__image img, img.wp-post-image, [data-large_image]",
  )
    .map((_, el) =>
      absolute($(el).attr("data-large_image") ?? $(el).attr("src"), url),
    )
    .get()
    .filter(Boolean) as string[];
  const images = [
    ...new Set(
      [...ldImages, ...galleryImages, microImage, ogImage].filter(
        Boolean,
      ) as string[],
    ),
  ];

  const offers = Array.isArray(ld?.offers) ? ld.offers[0] : ld?.offers;
  const brand = typeof ld?.brand === "string" ? ld.brand : ld?.brand?.name;
  const metaPrice =
    clean(
      $('meta[property="product:price:amount"], meta[itemprop="price"]')
        .first()
        .attr("content"),
    ) ?? clean($('meta[property="og:price:amount"]').first().attr("content"));
  const visiblePrice = clean(
    $('[itemprop="price"], [class*="price" i], [data-price]').first().text(),
  );
  const price = parsePrice(
    typeof offers?.price === "number"
      ? offers.price
      : offers?.price !== undefined
        ? String(offers.price)
        : (metaPrice ?? visiblePrice),
  );

  const currency =
    clean(offers?.priceCurrency) ??
    micro("priceCurrency") ??
    clean(
      $(
        'meta[property="product:price:currency"], meta[itemprop="priceCurrency"]',
      )
        .first()
        .attr("content"),
    );

  const ingredientsText = $(
    '[class*="ingredient" i], [id*="ingredient" i]',
  ).text();
  const ingredients: IngredientRecord[] = [];
  if (ingredientsText) {
    for (const piece of ingredientsText
      .split(/[\n,،•]+/)
      .map((x) => clean(x))
      .filter(Boolean)) {
      ingredients.push({ name: piece as string });
    }
  }

  return {
    canonicalUrl: absolute($('link[rel="canonical"]').attr("href"), url) ?? url,
    name,
    brand: clean(brand) ?? micro("brand") ?? undefined,
    description,
    categoryNames: crumbs.length ? [crumbs[crumbs.length - 1]] : [],
    breadcrumbs: crumbs,
    imageUrls: images,
    sku: clean(ld?.sku) ?? micro("sku"),
    barcode: clean(ld?.gtin13 ?? ld?.gtin12 ?? ld?.gtin14 ?? ld?.gtin),
    price,
    currency,
    availability: clean(offers?.availability) ?? micro("availability"),
    manufacturer: clean(ld?.manufacturer?.name ?? ld?.manufacturer),
    ingredients,
    attributes: {},
    source: { url, extractedAt: new Date().toISOString() },
  };
}

export function extractGeneric(
  url: string,
  html: string,
  technologies: ExtractedPage["technologies"],
): ExtractedPage {
  const $ = cheerio.load(html);
  const ldNodes = jsonLd($);
  const products = productNodes(ldNodes);
  const crumbs = breadcrumbs($).length
    ? breadcrumbs($)
    : breadcrumbsFromJsonLd(ldNodes);
  const hasProductJsonLd = products.length === 1;
  // Listing pages embed several Product nodes (or an ItemList): never persist
  // the first one as if it were a single product.
  const isListingPage = products.length > 1 || hasType(ldNodes, "ItemList");
  const hasMicrodataProduct = $('[itemtype*="Product"]').length > 0;
  const hasOgProduct = /product/i.test(
    clean($('meta[property="og:type"]').attr("content")) ?? "",
  );
  const hasPriceSignal =
    $(
      'meta[property="product:price:amount"], meta[itemprop="price"], meta[property="og:price:amount"], [itemprop="price"], [class*="price" i]',
    ).length > 0;
  const looksLikeProductUrl = /\/(products?|item|p|prd|dp)[\/_-]/i.test(
    new URL(url).pathname,
  );
  const product =
    !isListingPage &&
    (hasProductJsonLd ||
      hasMicrodataProduct ||
      hasOgProduct ||
      (hasPriceSignal && looksLikeProductUrl))
      ? productFromPage($, url, crumbs, products[0])
      : undefined;
  const links = $("a[href]")
    .map((_, el) => absolute($(el).attr("href"), url))
    .get()
    .filter(Boolean) as string[];
  const uniqueLinks = [...new Set(links)];
  const category: CategoryRecord | undefined =
    !product && crumbs.length
      ? {
          name: crumbs[crumbs.length - 1],
          parentName: crumbs.at(-2),
          sourceUrl: url,
          breadcrumbs: crumbs,
        }
      : undefined;
  const structured = extractPartitions($, url);

  return {
    url,
    title: clean($("title").text()),
    description: clean($('meta[name="description"]').attr("content")),
    canonicalUrl: absolute($('link[rel="canonical"]').attr("href"), url),
    breadcrumbs: crumbs,
    technologies,
    category,
    product,
    partitions: structured.partitions,
    textContent: structured.textContent,
    links: uniqueLinks,
    rawHtml: html,
  };
}
