import { assert } from "../manifest.ts";
import type { FaultRule } from "./profile.ts";

export interface ProxyFaultEntry {
  readonly ruleId: string;
  readonly method: string;
  readonly path: string;
  readonly action: FaultRule["action"];
  readonly status: number;
  readonly remaining: number;
}

export interface FaultProxyOptions {
  readonly targetUrl: string;
  readonly rules: readonly FaultRule[];
  readonly onLog?: (entry: ProxyFaultEntry) => void;
}

const ALLOWED_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
const HOP_HEADERS = [
  "connection",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
];
const RESPONSE_STRIP_HEADERS = [
  "connection",
  "keep-alive",
  "transfer-encoding",
  "upgrade",
  "content-encoding",
  "content-length",
];
const MAX_REQUEST_BYTES = 1_048_576;
const MAX_REQUEST_CHUNKS = 256;
const MAX_AUDIT_ENTRIES = 200;
const MAX_RULES = 16;
const UPSTREAM_TIMEOUT_MS = 30_000;

function normalizeUrl(raw: string): URL {
  assert(raw.length > 0, "fault proxy target URL must not be empty");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("fault proxy target URL must be valid");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("fault proxy target URL must use http or https");
  }
  assert(url.origin.length > 0, "fault proxy target URL needs an origin");
  return url;
}

function ruleMatches(rule: FaultRule, method: string, pathname: string): boolean {
  if (rule.method !== undefined && rule.method !== null && rule.method !== method) {
    return false;
  }
  if (rule.match.endsWith("*")) {
    return pathname.startsWith(rule.match.slice(0, -1));
  }
  return pathname === rule.match;
}

async function readBoundedBody(
  request: Request,
): Promise<{ readonly ok: boolean; readonly body: Uint8Array | null }> {
  const header = request.headers.get("content-length");
  if (header !== null) {
    const length = Number(header);
    if (!Number.isFinite(length) || length < 0 || length > MAX_REQUEST_BYTES) {
      return { ok: false, body: null };
    }
  }
  if (request.body === null) {
    return { ok: true, body: null };
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let count = 0;
  while (count < MAX_REQUEST_CHUNKS) {
    count += 1;
    const chunk = await reader.read();
    if (chunk.done) {
      break;
    }
    total += chunk.value.byteLength;
    if (total > MAX_REQUEST_BYTES) {
      await reader.cancel();
      return { ok: false, body: null };
    }
    chunks.push(chunk.value);
  }
  if (!reader.closed) {
    await reader.cancel();
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  assert(offset === total, "proxy request body length must match");
  assert(total <= MAX_REQUEST_BYTES, "proxy request body must stay bounded");
  return { ok: true, body: total === 0 ? null : body };
}

function forwardHeaders(headers: Headers, hasBody: boolean): Headers {
  const next = new Headers(headers);
  for (const name of HOP_HEADERS) {
    next.delete(name);
  }
  next.delete("accept-encoding");
  if (!hasBody) {
    next.delete("content-length");
  }
  assert(next.get("accept-encoding") === null, "proxy strips accept-encoding");
  return next;
}

export class FaultProxyServer {
  private readonly target: URL;
  private readonly rules: readonly FaultRule[];
  private readonly remaining = new Map<string, number>();
  private readonly logs: ProxyFaultEntry[] = [];
  private readonly onLog: ((entry: ProxyFaultEntry) => void) | undefined;
  private server: ReturnType<typeof Bun.serve> | null = null;
  private entryUrlValue: string | null = null;

  constructor(options: FaultProxyOptions) {
    assert(options.rules.length <= MAX_RULES, "fault proxy rules must stay bounded");
    this.target = normalizeUrl(options.targetUrl);
    this.rules = options.rules;
    this.onLog = options.onLog;
    const ids = new Set<string>();
    for (const rule of options.rules) {
      assert(!ids.has(rule.id), "fault proxy rule ids must be unique");
      ids.add(rule.id);
      this.remaining.set(rule.id, rule.count);
    }
  }

  get entryUrl(): string | null {
    return this.entryUrlValue;
  }

  entries(): readonly ProxyFaultEntry[] {
    assert(this.logs.length <= MAX_AUDIT_ENTRIES, "proxy audit log must stay bounded");
    return [...this.logs];
  }

  async start(): Promise<string> {
    if (this.entryUrlValue !== null) {
      assert(this.server !== null, "started fault proxy must retain its server");
      return this.entryUrlValue;
    }
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (request) => this.handle(request),
    });
    const port = server.port;
    if (port === undefined || !Number.isInteger(port) || port <= 0) {
      await server.stop(true);
      throw new Error("fault proxy did not bind a valid port");
    }
    const entry = `http://127.0.0.1:${port}/`;
    this.server = server;
    this.entryUrlValue = entry;
    assert(entry.startsWith("http://127.0.0.1:"), "fault proxy must bind loopback");
    assert(port > 0, "fault proxy port must be positive");
    return entry;
  }

  private matchRule(method: string, pathname: string): FaultRule | null {
    for (const rule of this.rules) {
      const remaining = this.remaining.get(rule.id) ?? 0;
      if (remaining > 0 && ruleMatches(rule, method, pathname)) {
        return rule;
      }
    }
    return null;
  }

  private recordFault(rule: FaultRule, method: string, pathname: string, remaining: number): void {
    const entry: ProxyFaultEntry = {
      ruleId: rule.id,
      method,
      path: pathname.slice(0, 220),
      action: rule.action,
      status: rule.status,
      remaining,
    };
    this.logs.push(entry);
    if (this.logs.length > MAX_AUDIT_ENTRIES) {
      this.logs.shift();
    }
    assert(this.logs.length <= MAX_AUDIT_ENTRIES, "proxy audit log must remain bounded");
    try {
      this.onLog?.(entry);
    } catch {
      return;
    }
  }

  private async applyFault(
    rule: FaultRule,
    method: string,
    pathname: string,
  ): Promise<Response | null> {
    const remaining = (this.remaining.get(rule.id) ?? 0) - 1;
    if (remaining < 0) {
      return null;
    }
    this.remaining.set(rule.id, remaining);
    this.recordFault(rule, method, pathname, remaining);
    if (rule.action === "abort") {
      return new Response("Replay proxy aborted request", {
        status: 502,
        headers: { "x-replay-fault": rule.id },
      });
    }
    if (rule.action === "status") {
      return new Response("Replay proxy injected fault", {
        status: rule.status,
        headers: { "x-replay-fault": rule.id },
      });
    }
    await new Promise((resolve) => setTimeout(resolve, rule.delayMs));
    return null;
  }

  private rewriteRequestOrigins(headers: Headers): void {
    const entry = this.entryUrlValue;
    if (entry === null) {
      return;
    }
    const proxyOrigin = new URL(entry).origin;
    for (const name of ["origin", "referer"]) {
      const value = headers.get(name);
      if (value !== null && value.startsWith(proxyOrigin)) {
        headers.set(name, `${this.target.origin}${value.slice(proxyOrigin.length)}`);
      }
    }
    assert(headers.get("host") === null, "proxy request must not pin a host header");
  }

  private rewriteResponseLocation(headers: Headers): void {
    const entry = this.entryUrlValue;
    const location = headers.get("location");
    if (entry === null || location === null) {
      return;
    }
    try {
      const resolved = new URL(location, this.target);
      if (resolved.origin !== this.target.origin) {
        return;
      }
      const proxy = new URL(`${resolved.pathname}${resolved.search}${resolved.hash}`, entry);
      headers.set("location", proxy.toString());
      assert(headers.get("location")?.startsWith(entry) === true, "location must rewrite");
    } catch {
      return;
    }
  }

  private async forward(request: Request, method: string, incoming: URL): Promise<Response> {
    const upstream = new URL(`${incoming.pathname}${incoming.search}`, this.target.origin);
    if (upstream.origin !== this.target.origin) {
      return new Response("Replay proxy rejected target path", { status: 400 });
    }
    const hasBody = method !== "GET" && method !== "HEAD";
    let body: Uint8Array | null = null;
    if (hasBody) {
      const read = await readBoundedBody(request);
      if (!read.ok) {
        return new Response("Replay proxy request body too large", { status: 413 });
      }
      body = read.body;
    }
    const headers = forwardHeaders(request.headers, body !== null);
    this.rewriteRequestOrigins(headers);
    const init: RequestInit = {
      method,
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    };
    if (body !== null) {
      const payload = body.buffer.slice(
        body.byteOffset,
        body.byteOffset + body.byteLength,
      ) as ArrayBuffer;
      init.body = payload;
      headers.set("content-length", String(payload.byteLength));
    }
    try {
      const response = await fetch(upstream.toString(), init);
      const outHeaders = new Headers(response.headers);
      for (const name of RESPONSE_STRIP_HEADERS) {
        outHeaders.delete(name);
      }
      this.rewriteResponseLocation(outHeaders);
      const redirectStatus = [301, 302, 303, 307, 308].includes(response.status);
      const noBody = method === "HEAD" || redirectStatus || response.status === 204 ||
        response.status === 205 || response.status === 304;
      const outBody = noBody ? null : response.body;
      assert(outBody === null || method !== "HEAD", "HEAD proxy response must not carry body");
      return new Response(outBody, {
        status: response.status,
        statusText: response.statusText,
        headers: outHeaders,
      });
    } catch {
      return new Response("Replay proxy upstream error", {
        status: 502,
        headers: { "x-replay-fault": "upstream-error" },
      });
    }
  }

  private async handle(request: Request): Promise<Response> {
    assert(this.target.origin.length > 0, "fault proxy needs a target origin");
    const method = request.method.toUpperCase();
    if (!ALLOWED_METHODS.has(method)) {
      return new Response("Replay proxy method not allowed", { status: 405 });
    }
    let incoming: URL;
    try {
      incoming = new URL(request.url);
    } catch {
      return new Response("Replay proxy received invalid URL", { status: 400 });
    }
    const rule = this.matchRule(method, incoming.pathname);
    if (rule !== null) {
      const fault = await this.applyFault(rule, method, incoming.pathname);
      if (fault !== null) {
        return fault;
      }
    }
    return this.forward(request, method, incoming);
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.entryUrlValue = null;
    if (server !== null) {
      await server.stop(true);
    }
    assert(this.server === null, "closed fault proxy must clear its server");
    assert(this.entryUrlValue === null, "closed fault proxy must clear its entry URL");
  }
}
