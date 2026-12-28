import { assert } from "../manifest.ts";
import type { HttpOracleResponse } from "./oracle.ts";

const FETCH_ORACLE_TIMEOUT_MS = 5_000;
const MAX_HTTP_BODY_CHARS = 16_000;
const MAX_HTTP_BODY_BYTES = 65_536;
const MAX_HTTP_READ_CHUNKS = 64;

export async function readBoundedHttpBody(
  response: Response,
  maxChars = MAX_HTTP_BODY_CHARS,
  maxBytes = MAX_HTTP_BODY_BYTES,
): Promise<string> {
  assert(maxChars > 0 && maxChars <= 262_144, "bounded body char limit out of range");
  assert(maxBytes > 0 && maxBytes <= 262_144, "bounded body byte limit out of range");
  if (response.body === null) {
    return "";
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  let chunks = 0;
  while (chunks < MAX_HTTP_READ_CHUNKS && bytes < maxBytes) {
    chunks += 1;
    const chunk = await reader.read();
    if (chunk.done) {
      break;
    }
    bytes += chunk.value.byteLength;
    text += decoder.decode(chunk.value, { stream: true });
    if (text.length >= maxChars || bytes >= maxBytes) {
      await reader.cancel();
      break;
    }
  }
  text += decoder.decode();
  const bounded = text.slice(0, maxChars);
  assert(bounded.length <= maxChars, "bounded HTTP body must stay bounded");
  assert(chunks <= MAX_HTTP_READ_CHUNKS, "HTTP body read chunk count must stay bounded");
  return bounded;
}

export async function fetchHttpOracle(
  targetUrl: string,
  path: string,
): Promise<HttpOracleResponse | null> {
  assert(path.startsWith("/"), "HTTP oracle path must be absolute");
  const target = new URL(targetUrl);
  const resolved = new URL(path, target.origin);
  if (resolved.origin !== target.origin) {
    return null;
  }
  assert(FETCH_ORACLE_TIMEOUT_MS > 0, "fetch oracle timeout must be positive");
  try {
    const response = await fetch(resolved.toString(), {
      redirect: "manual",
      signal: AbortSignal.timeout(FETCH_ORACLE_TIMEOUT_MS),
    });
    const status = response.status;
    assert(status >= 100 && status <= 599, "HTTP status must be valid");
    const body = await readBoundedHttpBody(response);
    return { status, body };
  } catch {
    return null;
  }
}
