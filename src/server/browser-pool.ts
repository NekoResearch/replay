import { existsSync } from "node:fs";
import { chromium, firefox, webkit, type Browser } from "playwright-core";
import { assert } from "../manifest.ts";
import { assertBrowserEngine, type BrowserEngine } from "../verifier/contracts.ts";
import { chromiumStatus, requireChromium } from "./chromium.ts";

const BROWSER_TYPES = { chromium, firefox, webkit } as const;
const CHROMIUM_ARGS = [
  "--no-sandbox", "--disable-dev-shm-usage",
  "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
];
const FIREFOX_PREFS = { "media.peerconnection.enabled": false };
const LAUNCH_TIMEOUT_MS = 20_000;
const browsers = new Map<BrowserEngine, Promise<Browser>>();

function requireEngine(engine: BrowserEngine): void {
  assertBrowserEngine(engine);
  if (engine === "chromium") {
    requireChromium();
    return;
  }
  const executablePath = BROWSER_TYPES[engine].executablePath();
  assert(executablePath.length > 0, "browser executable path must exist");
  if (!existsSync(executablePath)) {
    throw new Error(
      `Browser engine ${engine} is not installed at ${executablePath}. ` +
        `Run "bunx playwright-core@${chromiumStatus().version} install ${engine}" to install it.`,
    );
  }
}

export async function acquireBrowser(engine: BrowserEngine): Promise<Browser> {
  requireEngine(engine);
  const existing = browsers.get(engine);
  if (existing !== undefined) {
    const browser = await existing;
    if (browser.isConnected()) return browser;
    if (browsers.get(engine) === existing) browsers.delete(engine);
  }
  const current = browsers.get(engine);
  if (current !== undefined) return current;
  const launched = BROWSER_TYPES[engine].launch({
    headless: true,
    timeout: LAUNCH_TIMEOUT_MS,
    args: engine === "chromium" ? CHROMIUM_ARGS : [],
    ...(engine === "firefox" ? { firefoxUserPrefs: FIREFOX_PREFS } : {}),
  }).catch((error: unknown) => {
    browsers.delete(engine);
    throw error;
  });
  browsers.set(engine, launched);
  assert(browsers.size <= 3, "browser pool is bounded by engine count");
  const browser = await launched;
  assert(browser.isConnected(), "launched browser must be connected");
  return browser;
}

export async function closeSharedBrowsers(): Promise<void> {
  const pending = [...browsers.values()];
  assert(pending.length <= 3, "browser pool is bounded by engine count");
  browsers.clear();
  await Promise.allSettled(pending.map(async (launched) => (await launched).close()));
  assert(browsers.size === 0, "browser pool must be empty after close");
}
