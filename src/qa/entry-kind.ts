import { assert } from "../manifest.ts";

const PROBE_TIMEOUT_MS = 10_000;
const REDIRECTS_MAX = 5;

export type EntryKind = "web" | "api";

export async function entryKind(targetUrl: string): Promise<EntryKind> {
  assert(targetUrl.startsWith("http"), "only a web address is probed");
  const signal = AbortSignal.timeout(PROBE_TIMEOUT_MS);
  let url = new URL(targetUrl);
  const { origin } = url;
  try {
    for (let hop = 0; hop <= REDIRECTS_MAX; hop += 1) {
      const response = await fetch(url, {
        redirect: "manual", signal, headers: { accept: "text/html,*/*;q=0.8" },
      });
      await response.body?.cancel();
      const location = response.headers.get("location");
      const next = location === null ? null : new URL(location, url);
      if (next === null || next.origin !== origin) {
        const type = response.headers.get("content-type") ?? "";
        return /\b(?:html|xhtml)\b/i.test(type) ? "web" : "api";
      }
      url = next;
    }
  } catch {
    return "web";
  }
  assert(url.origin === origin, "a probe stays on the target");
  return "web";
}
