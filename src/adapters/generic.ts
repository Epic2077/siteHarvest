import type { SiteAdapter, UrlClassification } from "./types.js";

const PRODUCT_ROOTS =
  /^\/(products?|items?|detail|prd|sku|goods|buy|p|dp|gp|ip)(?:\/|$)/i;
const PRODUCT_PATH_HINT =
  /\/(products?|items?|detail|prd|sku|goods|buy|p|dp|gp|ip)[\/_-]/i;
const DISCOVERY_SEGMENTS =
  /(?:^|\/)(collections?|(?:product-)?categor(?:y|ies)|(?:product-)?tags?|catalog(?:ue)?|brands?|search|shop|store)(?:\/|$)/i;
const REJECT_SEGMENTS =
  /(?:^|\/)(blog|news|articles?|posts?|magazine|about|contact|careers?|jobs?|faq|help|support|terms|privacy|polic(?:y|ies)|legal|cookies?|returns?|shipping|delivery|account|login|register|signup|signin|auth|cart|checkout|wishlist|compare|orders?|track)(?=[\/_.-]|$)/i;
const REJECT_EXTENSION =
  /\.(?:avif|bmp|css|csv|docx?|gif|gz|ico|jpe?g|js|json|m4a|mp3|mp4|mov|ogg|otf|pdf|png|pptx?|rar|rss|svg|tar|ttf|txt|wav|webm|webp|woff2?|xlsx?|xml|zip)$/i;

function classifyGenericUrl(url: string): UrlClassification {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "reject";
  }

  const path = parsed.pathname.replace(/\/+$/, "") || "/";
  if (REJECT_EXTENSION.test(path)) return "reject";
  if (REJECT_SEGMENTS.test(path)) return "reject";

  if (path === "/") return "discovery";

  if (PRODUCT_ROOTS.test(path)) {
    const segments = path.split("/").filter(Boolean);
    const last = segments[segments.length - 1].toLowerCase();
    // /products, /products/page, /products/all … are listings
    if (
      segments.length === 1 ||
      ["page", "search", "filter", "all", "new"].includes(last)
    )
      return "discovery";
    return "product";
  }
  if (PRODUCT_PATH_HINT.test(path)) return "product";
  if (DISCOVERY_SEGMENTS.test(path)) return "discovery";

  const queryKeys = [...parsed.searchParams.keys()].map((key) =>
    key.toLowerCase(),
  );
  if (
    queryKeys.some((key) =>
      /page|categor|collection|search|sort|filter|brand|tag/.test(key),
    )
  )
    return "discovery";

  // Unknown shapes are treated as potential product pages: the extractor
  // decides based on on-page signals (JSON-LD, microdata, price), so this is
  // conservative enough not to fabricate products from listings.
  return "product";
}

export const genericAdapter: SiteAdapter = {
  name: "generic",
  matches: () => true,
  discoverUrls: (page) => page.links,
  classifyUrl: classifyGenericUrl,
};
