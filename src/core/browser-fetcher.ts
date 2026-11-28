import type { Browser, BrowserContext } from "playwright";
import type { FetchResult } from "./fetcher.js";

const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";

const looksLikeChallenge = (body: string): boolean =>
  body.length < 20000 &&
  (body.includes("_dgjsc") ||
    body.includes("JavaScript is required") ||
    body.includes("Just a moment"));

/**
 * Browser-backed fetcher: drives a real system Chrome/Edge through Playwright
 * so TLS/JS bot challenges (418 pages, JS redirect walls) are handled like a
 * real visitor. Used when the plain HTTP fetcher is challenged.
 */
export class BrowserFetcher {
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;

  constructor(
    private readonly delayMs = Number(process.env.CRAWLER_DELAY_MS ?? 0),
  ) {}

  private async launch(): Promise<Browser> {
    if (this.browser) return this.browser;
    const { chromium } = await import("playwright");
    for (const channel of ["msedge", "chrome"] as const) {
      try {
        this.browser = await chromium.launch({
          channel,
          headless: true,
          args: ["--disable-blink-features=AutomationControlled"],
        });
        return this.browser;
      } catch {
        /* try the next channel */
      }
    }
    throw new Error(
      "No system browser found for playwright. Run `npx playwright install chromium`.",
    );
  }

  private async getContext(): Promise<BrowserContext> {
    const browser = await this.launch();
    if (!this.context) {
      this.context = await browser.newContext({
        userAgent: BROWSER_USER_AGENT,
        locale: "en-US",
        viewport: { width: 1366, height: 768 },
      });
    }
    return this.context;
  }

  async get(url: string): Promise<FetchResult> {
    const context = await this.getContext();
    if (this.delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    }

    // Fast path: the browser's own network stack (proper TLS fingerprint).
    try {
      const response = await context.request.get(url, {
        headers: {
          "user-agent": BROWSER_USER_AGENT,
          accept:
            "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "accept-language": "en-US,en;q=0.9",
        },
        timeout: 60000,
        maxRedirects: 10,
      });
      const body = await response.text();
      if (response.ok() && !looksLikeChallenge(body)) {
        return {
          url: response.url(),
          status: response.status(),
          contentType: response.headers()["content-type"] ?? "",
          html: body,
          headers: response.headers(),
        };
      }
    } catch {
      /* fall through to the full browser pass */
    }

    // Full browser pass: executes JS so challenge pages can solve themselves.
    const page = await context.newPage();
    try {
      const response = await page.goto(url, {
        waitUntil: "domcontentloaded",
        timeout: 60000,
      });
      // Only wait while a JS challenge is visible; return immediately otherwise.
      let html = await page.content();
      for (let wait = 0; wait < 4 && looksLikeChallenge(html); wait++) {
        await page.waitForTimeout(500);
        html = await page.content();
      }
      return {
        url: page.url(),
        status: response?.status() ?? 200,
        contentType: "text/html; charset=utf-8",
        html,
        headers: {},
      };
    } finally {
      await page.close().catch(() => undefined);
    }
  }

  async close(): Promise<void> {
    if (this.context) await this.context.close().catch(() => undefined);
    if (this.browser) await this.browser.close().catch(() => undefined);
    this.context = null;
    this.browser = null;
  }
}
