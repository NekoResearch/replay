import type { BrowserContext, Page } from "playwright-core";
import { assert } from "../manifest.ts";

const READER_KEY = "replay.unchangedForMs";

function watchRender(key: string): void {
  const now = performance.now.bind(performance);
  const later = setTimeout.bind(globalThis);
  let changedAtMs = now();
  const touch = (): void => { changedAtMs = now(); };
  new MutationObserver(touch)
    .observe(document, { childList: true, characterData: true, subtree: true });
  if (PerformanceObserver.supportedEntryTypes.includes("longtask")) {
    new PerformanceObserver(touch).observe({ type: "longtask" });
  }
  const read = (): Promise<number> =>
    new Promise((done) => later(() => done(now() - changedAtMs), 0));
  Object.defineProperty(globalThis, Symbol.for(key), { value: read, configurable: true });
}

export async function watchPages(context: BrowserContext): Promise<void> {
  assert(context.pages().length === 0, "pages are watched from their first document");
  await context.addInitScript(watchRender, READER_KEY);
}

export async function unchangedForMs(page: Page, timeoutMs: number): Promise<number> {
  assert(timeoutMs > 0, "reading the page clock needs a time limit");
  assert(!page.isClosed(), "only an open page has a clock");
  const read = page.evaluate(async (key) => {
    const reader: unknown = Reflect.get(globalThis, Symbol.for(key));
    const unchangedMs: unknown = typeof reader === "function" ? await reader() : 0;
    return typeof unchangedMs === "number" ? unchangedMs : 0;
  }, READER_KEY).catch(() => 0);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<number>((done) => { timer = setTimeout(done, timeoutMs, 0); });
  const unchangedMs = await Promise.race([read, late]).finally(() => clearTimeout(timer));
  return Number.isFinite(unchangedMs) ? Math.max(0, unchangedMs) : 0;
}
