import { crawlWithFirecrawl } from "./firecrawl";
import { crawlWebsite as localCrawl } from "./local";
import { CrawlResult } from "./types";

const DEFAULT_MAX_PAGES = 80;
const HARD_MAX_PAGES = 200;

function resolveMaxPages(): number {
  const raw = Number(process.env.CRAWL_MAX_PAGES);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_MAX_PAGES;
  return Math.min(Math.floor(raw), HARD_MAX_PAGES);
}

export async function crawlWebsite(url: string): Promise<CrawlResult> {
  if (process.env.FIRECRAWL_API_KEY) {
    const firecrawlResult = await crawlWithFirecrawl(url, resolveMaxPages());
    if (firecrawlResult.success && firecrawlResult.pages.length > 0) {
      return firecrawlResult;
    }
    console.warn("[CRAWLER] Firecrawl was not successful, falling back to local crawler...");
  }
  return localCrawl(url);
}

export * from "./types";
export { pagesToSourceDocuments } from "./transformer";
