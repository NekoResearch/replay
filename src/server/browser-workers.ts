import type { Browser, CDPSession } from "playwright-core";
import { assert } from "../manifest.ts";

const DETACH_TIMEOUT_MS = 2_000;

async function detach(session: CDPSession): Promise<void> {
  assert(DETACH_TIMEOUT_MS > 0, "leaving the browser needs a time limit");
  const detached = session.detach().catch(() => undefined);
  await Promise.race([detached, new Promise((done) => setTimeout(done, DETACH_TIMEOUT_MS))]);
}

export async function watchSharedWorkers(
  browser: Browser,
  onStarted: (url: string) => void,
): Promise<() => Promise<void>> {
  assert(typeof onStarted === "function", "a worker watch needs a listener");
  assert(browser.browserType().name() === "chromium", "only Chromium hides worker scripts");
  const session = await browser.newBrowserCDPSession().catch(() => null);
  if (session === null) return async () => undefined;
  session.on("Target.targetCreated", ({ targetInfo }) => {
    if (targetInfo.type === "shared_worker") onStarted(targetInfo.url.replace(/#.*$/, ""));
  });
  await session.send("Target.setDiscoverTargets", { discover: true }).catch(() => undefined);
  return () => detach(session);
}
