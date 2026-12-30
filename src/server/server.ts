import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, lstatSync, readdirSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import { assert } from "../manifest.ts";
import { isSourceCheckout } from "../layout.ts";
import { seedSelfHostTarget, TargetInputError, TargetStore } from "./targets.ts";
import { SessionInputError, SessionManager } from "./manager.ts";
import { TakeoverInputError, TakeoverStateError } from "../verifier/takeover.ts";
import { ModelCatalog, type CatalogSnapshot } from "./providers.ts";
import {
  clearProviderKey,
  publicSettings,
  updateModelSetting,
  updateProviderKey,
} from "./settings.ts";
import { repoRoot, SessionStore } from "./store.ts";
import type { StartSessionRequest } from "./types.ts";
import { handleTargetAuxApi } from "./runtime-api.ts";

const MAX_BODY_BYTES = 64_000;
const SERVER_IDLE_TIMEOUT_SECONDS = 255;
const DEFAULT_PORT = 4174;
const DEFAULT_HOST = "127.0.0.1";
const SSE_HEARTBEAT_MS = 15_000;
const TERMINAL_STATUSES = new Set(["completed", "completed_deadline", "failed", "stopped"]);

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".jsonl": "application/x-ndjson; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webm": "video/webm",
  ".zip": "application/zip",
  ".woff2": "font/woff2",
  ".ico": "image/x-icon",
  ".map": "application/json",
  ".webmanifest": "application/manifest+json",
};

function jsonResponse(value: unknown, status = 200): Response {
  assert(status >= 200 && status <= 599, "invalid HTTP status");
  assert(value !== undefined, "JSON response value must not be undefined");
  return Response.json(value, { status });
}

function errorResponse(message: string, status: number): Response {
  assert(message.length > 0, "error message must not be empty");
  assert(status >= 400 && status <= 599, "error status must be a failure code");
  return jsonResponse({ error: message }, status);
}

function contentTypeFor(path: string): string {
  assert(path.length > 0, "content type needs a path");
  const dot = path.lastIndexOf(".");
  if (dot === -1) {
    return "application/octet-stream";
  }
  const type = CONTENT_TYPES[path.slice(dot).toLowerCase()] ?? "application/octet-stream";
  assert(type.length > 0, "content type must not be empty");
  return type;
}

async function readJsonObject(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (text.length === 0) {
    throw new SessionInputError("request body must be JSON");
  }
  if (Buffer.byteLength(text) > MAX_BODY_BYTES) {
    throw new SessionInputError(`request body exceeds ${MAX_BODY_BYTES} bytes`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new SessionInputError("request body is not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new SessionInputError("request body must be a JSON object");
  }
  assert(text.length <= MAX_BODY_BYTES, "request body text must stay bounded");
  assert(typeof parsed === "object", "parsed body must be an object");
  return parsed as Record<string, unknown>;
}

interface ByteRange {
  readonly start: number;
  readonly end: number;
}

type RangeSelection =
  | { readonly kind: "none" }
  | { readonly kind: "range"; readonly start: number; readonly end: number }
  | { readonly kind: "unsatisfiable" };

function parseRangeInteger(raw: string): number | null {
  assert(raw.length <= 15, "range integer must stay bounded");
  if (!/^\d+$/.test(raw)) {
    return null;
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    return null;
  }
  assert(Number.isSafeInteger(value), "range integer must be safe");
  return value;
}

function parseByteRange(header: string | null, size: number): RangeSelection {
  assert(size >= 0, "artifact size must be non-negative");
  if (header === null) {
    return { kind: "none" };
  }
  const trimmed = header.trim();
  if (!trimmed.toLowerCase().startsWith("bytes=") || trimmed.includes(",")) {
    return { kind: "none" };
  }
  const match = /^(\d*)-(\d*)$/.exec(trimmed.slice(6).trim());
  if (match === null) {
    return { kind: "none" };
  }
  const startRaw = match[1] ?? "";
  const endRaw = match[2] ?? "";
  if (startRaw.length === 0 && endRaw.length === 0) {
    return { kind: "none" };
  }
  if (startRaw.length === 0) {
    const suffix = parseRangeInteger(endRaw);
    if (suffix === null || suffix <= 0 || size === 0) {
      return { kind: "unsatisfiable" };
    }
    const start = Math.max(0, size - suffix);
    assert(start >= 0 && start < size, "suffix range start must be inside file");
    assert(size - 1 >= start, "suffix range end must not precede start");
    return { kind: "range", start, end: size - 1 };
  }
  const start = parseRangeInteger(startRaw);
  if (start === null || start < 0 || start >= size) {
    return { kind: "unsatisfiable" };
  }
  let end = size - 1;
  if (endRaw.length > 0) {
    const parsedEnd = parseRangeInteger(endRaw);
    if (parsedEnd === null || parsedEnd < start) {
      return { kind: "unsatisfiable" };
    }
    end = Math.min(parsedEnd, size - 1);
  }
  assert(start >= 0 && start < size, "range start must be inside file");
  assert(end >= start && end < size, "range end must stay inside file");
  return { kind: "range", start, end };
}

function artifactResponse(
  request: Request,
  store: SessionStore,
  id: string,
  relative: string,
): Response {
  assert(id.length > 0, "artifact session id must not be empty");
  assert(relative.length > 0, "artifact path must not be empty");
  let file: string;
  try {
    file = store.artifactPath(id, relative);
  } catch {
    return errorResponse("invalid artifact path", 400);
  }
  if (!existsSync(file) || !statSync(file).isFile()) {
    return errorResponse("artifact not found", 404);
  }
  const size = statSync(file).size;
  assert(size >= 0, "artifact size must be non-negative");
  const headers = new Headers();
  headers.set("content-type", contentTypeFor(file));
  headers.set("cache-control", "private, max-age=60");
  headers.set("accept-ranges", "bytes");
  const selected = parseByteRange(request.headers.get("range"), size);
  if (selected.kind === "unsatisfiable") {
    headers.set("content-range", `bytes */${size}`);
    return new Response(null, { status: 416, headers });
  }
  if (selected.kind === "range") {
    const range: ByteRange = { start: selected.start, end: selected.end };
    const length = range.end - range.start + 1;
    assert(length > 0, "range length must be positive");
    headers.set("content-range", `bytes ${range.start}-${range.end}/${size}`);
    headers.set("content-length", String(length));
    const body = request.method === "HEAD"
      ? null
      : Bun.file(file).slice(range.start, range.end + 1);
    return new Response(body, { status: 206, headers });
  }
  headers.set("content-length", String(size));
  const body = request.method === "HEAD" ? null : Bun.file(file);
  return new Response(body, { status: 200, headers });
}

function staticResponse(webDist: string, pathname: string): Response {
  assert(webDist.length > 0, "web dist must not be empty");
  assert(pathname.startsWith("/"), "static path must be absolute");
  let decoded = pathname;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return errorResponse("invalid path", 400);
  }
  if (decoded.includes("\0") || decoded.split("/").includes("..")) {
    return errorResponse("invalid path", 400);
  }
  const relative = decoded === "/" ? "index.html" : decoded.replace(/^\/+/, "");
  const target = resolve(webDist, relative);
  const inside = target === webDist || target.startsWith(webDist + sep);
  if (!inside) {
    return errorResponse("invalid path", 400);
  }
  if (existsSync(target) && statSync(target).isFile()) {
    const headers = new Headers();
    headers.set("content-type", contentTypeFor(target));
    return new Response(Bun.file(target), { status: 200, headers });
  }
  const index = resolve(webDist, "index.html");
  if (!existsSync(index)) {
    return new Response(
      "Replay web assets are not built. Run `bun run build:web` first.",
      { status: 503, headers: { "content-type": "text/plain; charset=utf-8" } },
    );
  }
  const headers = new Headers();
  headers.set("content-type", "text/html; charset=utf-8");
  return new Response(Bun.file(index), { status: 200, headers });
}

function eventCursor(request: Request, url: URL): number | null {
  assert(url.pathname.startsWith("/api/"), "event cursor needs an API URL");
  const raw = request.headers.get("last-event-id") ?? url.searchParams.get("after") ?? "0";
  if (!/^\d+$/.test(raw)) {
    return null;
  }
  const cursor = Number(raw);
  const valid = Number.isSafeInteger(cursor);
  assert(!valid || cursor >= 0, "event cursor must be non-negative");
  return valid ? cursor : null;
}

interface StreamEvent {
  readonly seq: number;
  readonly type: string;
  readonly data: Record<string, unknown>;
}

function enqueueSse(
  controller: ReadableStreamDefaultController<Uint8Array>,
  encoder: TextEncoder,
  payload: string,
): boolean {
  assert(payload.length > 0, "SSE payload must not be empty");
  assert(payload.endsWith("\n\n"), "SSE payload must end with blank line");
  try {
    controller.enqueue(encoder.encode(payload));
    return true;
  } catch {
    return false;
  }
}

function createSessionEventStream(
  recordId: string, status: string, after: number, manager: SessionManager,
): ReadableStream<Uint8Array> {
  assert(recordId.length > 0, "event stream needs a session id");
  const encoder = new TextEncoder();
  let cleanup: (() => void) | null = null;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  let closed = false;
  const cleanupStream = (): void => {
    if (heartbeat !== null) {
      clearInterval(heartbeat);
      heartbeat = null;
    }
    cleanup?.();
    cleanup = null;
  };
  const stop = (controller: ReadableStreamDefaultController<Uint8Array>): void => {
    if (closed) {
      return;
    }
    closed = true;
    cleanupStream();
    try {
      controller.close();
    } catch {
      return;
    }
  };
  const pushEvent = (
    controller: ReadableStreamDefaultController<Uint8Array>,
    event: StreamEvent,
  ): void => {
    if (closed) {
      return;
    }
    const payload = `id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`;
    if (!enqueueSse(controller, encoder, payload)) {
      stop(controller);
      return;
    }
    if (event.type === "session.done") {
      stop(controller);
    }
  };
  const startHeartbeat = (controller: ReadableStreamDefaultController<Uint8Array>): void => {
    heartbeat = setInterval(() => {
      if (!closed && !enqueueSse(controller, encoder, ": ping\n\n")) {
        stop(controller);
      }
    }, SSE_HEARTBEAT_MS);
  };
  const cancel = (): void => { closed = true; cleanupStream(); };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      cleanup = manager.subscribe(recordId, after, (event) => pushEvent(controller, event));
      if (closed) {
        cleanup?.();
        cleanup = null;
        return;
      }
      if (TERMINAL_STATUSES.has(status)) {
        stop(controller);
        return;
      }
      startHeartbeat(controller);
    },
    cancel,
  });
  return stream;
}

function sessionEventsResponse(
  request: Request,
  url: URL,
  id: string,
  store: SessionStore,
  manager: SessionManager,
): Response {
  assert(id.length > 0, "session event response needs a session id");
  const record = store.read(id);
  if (record === null) {
    return errorResponse("session not found", 404);
  }
  assert(record.status.length > 0, "stored session must have a status");
  const after = eventCursor(request, url);
  if (after === null) {
    return errorResponse("after must be a non-negative integer", 400);
  }
  const stream = createSessionEventStream(record.id, record.status, after, manager);
  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  });
}

function messageOf(error: unknown): string {
  const message = (error instanceof Error ? error.message : String(error)).slice(0, 500);
  assert(typeof message === "string", "error message must be a string");
  assert(message.length <= 500, "error message must stay bounded");
  return message;
}

async function settingsResponse(catalog: ModelCatalog): Promise<Response> {
  assert(catalog !== null, "settings response needs a catalog");
  let snapshot: CatalogSnapshot | null = null;
  let error: string | null = null;
  try {
    snapshot = await catalog.snapshot();
  } catch (caught) {
    error = messageOf(caught);
  }
  return jsonResponse({
    settings: publicSettings(snapshot, error ?? snapshot?.error ?? null),
  });
}

async function handleTargetApi(
  request: Request,
  method: string,
  pathname: string,
  targets: TargetStore,
): Promise<Response | null> {
  assert(method.length > 0, "HTTP method must not be empty");
  if (pathname === "/api/targets" && method === "GET") {
    const listed = targets.list();
    assert(listed.length <= 500, "listed targets must stay bounded");
    assert(listed.every((target) => target.id.length > 0), "listed targets must have ids");
    return jsonResponse({ targets: listed });
  }
  if (pathname === "/api/targets" && method === "POST") {
    try {
      const body = await readJsonObject(request);
      return jsonResponse({ target: targets.create(body) }, 201);
    } catch (error) {
      if (error instanceof TargetInputError || error instanceof SessionInputError) {
        return errorResponse(error.message, 400);
      }
      throw error;
    }
  }
  const match = /^\/api\/targets\/([a-z0-9-]+)$/.exec(pathname);
  if (match === null) {
    return null;
  }
  const id = match[1] ?? "";
  assert(id.length > 0, "target route id must not be empty");
  if (method === "GET") {
    const target = targets.get(id);
    return target === null ? errorResponse("target not found", 404) : jsonResponse({ target });
  }
  if (method === "DELETE") {
    return targets.delete(id)
      ? jsonResponse({ deleted: true })
      : errorResponse("target not found", 404);
  }
  if (method === "PATCH" || method === "PUT") {
    try {
      const body = await readJsonObject(request);
      const target = targets.update(id, body);
      return target === null ? errorResponse("target not found", 404) : jsonResponse({ target });
    } catch (error) {
      if (error instanceof TargetInputError || error instanceof SessionInputError) {
        return errorResponse(error.message, 400);
      }
      throw error;
    }
  }
  return errorResponse("method not allowed", 405);
}

async function handleProviderConnect(
  request: Request,
  catalog: ModelCatalog,
): Promise<Response> {
  assert(catalog !== null, "provider connect needs a catalog");
  try {
    const body = await readJsonObject(request);
    const providerId = updateProviderKey(body["providerId"], body["apiKey"]);
    const snapshot = await catalog.invalidate();
    assert(snapshot.providers.some((provider) => provider.id === providerId), "provider exists");
    const response = await settingsResponse(catalog);
    assert(response.status === 200, "provider connect must succeed");
    return response;
  } catch (error) {
    if (error instanceof SessionInputError) {
      return errorResponse(error.message, 400);
    }
    return errorResponse(messageOf(error), 400);
  }
}

async function handleProviderDisconnect(
  request: Request,
  catalog: ModelCatalog,
): Promise<Response> {
  assert(catalog !== null, "provider disconnect needs a catalog");
  try {
    const body = await readJsonObject(request);
    const providerId = clearProviderKey(body["providerId"]);
    const snapshot = await catalog.invalidate();
    assert(snapshot.providers.some((provider) => provider.id === providerId), "provider exists");
    const response = await settingsResponse(catalog);
    assert(response.status === 200, "provider disconnect must succeed");
    return response;
  } catch (error) {
    if (error instanceof SessionInputError) {
      return errorResponse(error.message, 400);
    }
    return errorResponse(messageOf(error), 400);
  }
}

function assertAvailableModel(snapshot: CatalogSnapshot, rawModel: unknown): void {
  assert(snapshot.models.length <= 10_000, "model snapshot must stay bounded");
  if (rawModel === null) {
    return;
  }
  if (typeof rawModel !== "string") {
    throw new SessionInputError("model must be a string or null");
  }
  const trimmed = rawModel.trim();
  if (trimmed.length === 0) {
    return;
  }
  const model = snapshot.models.find((item) => item.id === trimmed);
  if (model === undefined) {
    throw new SessionInputError(`model ${trimmed} is not available`);
  }
  const provider = snapshot.providers.find((item) => item.id === model.providerId);
  if (provider === undefined || !provider.configured) {
    const name = provider?.name ?? model.providerName;
    throw new SessionInputError(`Model provider ${name} has no API key. Add it in Settings.`);
  }
}

async function handleCatalogApi(
  request: Request,
  method: string,
  pathname: string,
  url: URL,
  catalog: ModelCatalog,
): Promise<Response | null> {
  assert(method.length > 0, "HTTP method must not be empty");
  assert(catalog !== null, "catalog route needs a catalog");
  if (pathname === "/api/models" && method === "GET") {
    try {
      const snapshot = await catalog.snapshot();
      assert(snapshot.providers.length > 0, "catalog needs providers");
      return jsonResponse({
        models: snapshot.models,
        providers: snapshot.providers,
        defaultModel: snapshot.defaultModel,
        error: snapshot.error,
      });
    } catch (error) {
      return jsonResponse({
        models: [],
        providers: [],
        defaultModel: null,
        error: messageOf(error),
      });
    }
  }
  if (pathname === "/api/settings" && method === "GET") {
    return settingsResponse(catalog);
  }
  if (pathname === "/api/settings" && (method === "POST" || method === "PUT")) {
    try {
      const body = await readJsonObject(request);
      if (!("model" in body)) {
        throw new SessionInputError("model is required");
      }
      const rawModel = body["model"];
      if (rawModel !== null && (typeof rawModel !== "string" || rawModel.trim().length > 0)) {
        assertAvailableModel(await catalog.snapshot(), rawModel);
      }
      updateModelSetting(rawModel);
      return await settingsResponse(catalog);
    } catch (error) {
      if (error instanceof SessionInputError) {
        return errorResponse(error.message, 400);
      }
      return errorResponse(messageOf(error), 400);
    }
  }
  if (pathname === "/api/providers/connect" && method === "POST") {
    return handleProviderConnect(request, catalog);
  }
  if (pathname === "/api/providers/disconnect" && method === "POST") {
    return handleProviderDisconnect(request, catalog);
  }
  return null;
}

async function handleSessionControl(
  request: Request,
  id: string,
  rest: string,
  method: string,
  store: SessionStore,
  manager: SessionManager,
): Promise<Response | null> {
  assert(id.length > 0, "session control needs an id");
  if (method !== "POST") {
    return null;
  }
  if (!store.exists(id)) {
    const known = rest === "stop" || rest === "pause" || rest === "resume" ||
      rest === "takeover";
    return known ? errorResponse("session not found", 404) : null;
  }
  if (rest === "stop") {
    return jsonResponse({ stopped: manager.stop(id) });
  }
  if (rest === "pause") {
    return jsonResponse({ paused: manager.pause(id) });
  }
  if (rest === "resume") {
    return jsonResponse({ paused: manager.resume(id) });
  }
  if (rest === "takeover") {
    try {
      const body = await readJsonObject(request);
      return jsonResponse(await manager.takeover(id, body));
    } catch (error) {
      if (error instanceof SessionInputError || error instanceof TakeoverInputError) {
        return errorResponse(error.message, 400);
      }
      if (error instanceof TakeoverStateError) {
        return errorResponse(error.message, 409);
      }
      throw error;
    }
  }
  return null;
}

function isApiAuthorized(request: Request): boolean {
  const token = process.env["REPLAY_API_TOKEN"];
  if (typeof token !== "string" || token.length === 0) {
    return true;
  }
  if (token.length > 1_000) {
    return false;
  }
  const header = request.headers.get("authorization");
  if (header === null || !header.startsWith("Bearer ")) {
    return false;
  }
  const presented = header.slice("Bearer ".length);
  if (presented.length === 0 || presented.length > 1_000) {
    return false;
  }
  const expected = createHash("sha256").update(token).digest();
  const actual = createHash("sha256").update(presented).digest();
  const equal = timingSafeEqual(expected, actual);
  assert(typeof equal === "boolean", "token comparison must be boolean");
  return equal;
}

interface ArtifactEntry {
  readonly path: string;
  readonly bytes: number;
  readonly modifiedAt: number;
}

function collectArtifacts(
  dir: string,
  relative: string,
  output: ArtifactEntry[],
  depth: number,
): void {
  assert(depth >= 0 && depth <= 6, "artifact walk depth must stay bounded");
  if (output.length >= 500) {
    return;
  }
  let names: string[];
  try {
    names = readdirSync(dir).sort();
  } catch {
    return;
  }
  for (const name of names.slice(0, 200)) {
    if (output.length >= 500) {
      break;
    }
    const full = resolve(dir, name);
    const rel = relative.length === 0 ? name : `${relative}/${name}`;
    let stat;
    try {
      stat = lstatSync(full);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink()) {
      continue;
    }
    if (stat.isDirectory()) {
      if (depth < 6) {
        collectArtifacts(full, rel, output, depth + 1);
      }
      continue;
    }
    if (stat.isFile()) {
      output.push({ path: rel, bytes: stat.size, modifiedAt: stat.mtimeMs });
    }
  }
}

function artifactManifestResponse(store: SessionStore, id: string): Response | null {
  if (!store.exists(id)) {
    return errorResponse("session not found", 404);
  }
  const artifacts: ArtifactEntry[] = [];
  collectArtifacts(store.artifactsDir(id), "", artifacts, 0);
  const sorted = artifacts.sort((left, right) => left.path.localeCompare(right.path));
  assert(sorted.length <= 500, "artifact manifest must stay bounded");
  return jsonResponse({ artifacts: sorted });
}

async function handleSessionApi(
  request: Request,
  method: string,
  pathname: string,
  url: URL,
  store: SessionStore,
  manager: SessionManager,
): Promise<Response> {
  if (pathname === "/api/sessions" && method === "GET") {
    return jsonResponse({ sessions: manager.list() });
  }
  if (pathname === "/api/sessions" && method === "POST") {
    try {
      const body = await readJsonObject(request);
      const raw = body as Partial<StartSessionRequest>;
      return jsonResponse(await manager.start(raw), 201);
    } catch (error) {
      if (error instanceof SessionInputError) {
        return errorResponse(error.message, 400);
      }
      const message = error instanceof Error ? error.message : String(error);
      return errorResponse(`failed to start session: ${message.slice(0, 300)}`, 500);
    }
  }
  const sessionMatch = /^\/api\/sessions\/([a-z0-9-]+)(?:\/(.*))?$/.exec(pathname);
  if (sessionMatch === null) {
    return errorResponse("not found", 404);
  }
  const id = sessionMatch[1] ?? "";
  const rest = sessionMatch[2] ?? "";
  if (rest === "" && method === "GET") {
    const detail = manager.detail(id);
    return detail === null ? errorResponse("session not found", 404) : jsonResponse(detail);
  }
  const controlResponse = await handleSessionControl(request, id, rest, method, store, manager);
  if (controlResponse !== null) {
    return controlResponse;
  }
  if (rest === "events" && method === "GET") {
    return sessionEventsResponse(request, url, id, store, manager);
  }
  if (rest === "artifacts" && method === "GET") {
    return artifactManifestResponse(store, id) ?? errorResponse("session not found", 404);
  }
  if (rest.startsWith("artifacts/") && (method === "GET" || method === "HEAD")) {
    return artifactResponse(request, store, id, rest.slice("artifacts/".length));
  }
  return errorResponse("not found", 404);
}

async function handleApi(
  request: Request,
  pathname: string,
  url: URL,
  store: SessionStore,
  manager: SessionManager,
  targets: TargetStore,
  catalog: ModelCatalog,
): Promise<Response> {
  const method = request.method;
  assert(pathname.startsWith("/api/"), "API handler needs an API path");
  assert(method.length > 0, "API request method must be set");
  if (pathname === "/api/health" && method === "GET") {
    return jsonResponse(await manager.health());
  }
  const targetResponse = await handleTargetApi(request, method, pathname, targets);
  if (targetResponse !== null) {
    return targetResponse;
  }
  const auxTargetResponse = await handleTargetAuxApi(request, url, pathname, targets);
  if (auxTargetResponse !== null) {
    return auxTargetResponse;
  }
  const catalogResponse = await handleCatalogApi(request, method, pathname, url, catalog);
  if (catalogResponse !== null) {
    return catalogResponse;
  }
  const groupLinks = /^\/api\/groups\/(g-[a-z0-9-]+)\/cross-lens-links$/.exec(pathname);
  if (groupLinks !== null && method === "GET") {
    const groupId = groupLinks[1] ?? "";
    try {
      return jsonResponse({ groupId, links: manager.crossLensLinks(groupId) });
    } catch (error) {
      return errorResponse(`cross-lens links failed: ${String(error).slice(0, 200)}`, 400);
    }
  }
  if (pathname === "/api/plans" && method === "POST") {
    try {
      const body = await readJsonObject(request);
      return jsonResponse(await manager.plan(body as Partial<StartSessionRequest>));
    } catch (error) {
      if (error instanceof SessionInputError) {
        return errorResponse(error.message, 400);
      }
      throw error;
    }
  }
  return handleSessionApi(request, method, pathname, url, store, manager);
}

export interface ServerOptions {
  readonly store?: SessionStore;
  readonly manager?: SessionManager;
  readonly targets?: TargetStore;
  readonly catalog?: ModelCatalog;
  readonly webDist?: string;
}

export function createHandler(
  options: ServerOptions = {},
): (request: Request) => Promise<Response> {
  const store = options.store ?? new SessionStore();
  const targets = options.targets ?? new TargetStore();
  const catalog = options.catalog ?? new ModelCatalog();
  const manager = options.manager ?? new SessionManager(store, { targets, catalog });
  const webDist = resolve(options.webDist ?? resolve(repoRoot(), "web/dist"));
  assert(webDist.length > 0, "web dist path must not be empty");
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    try {
      if (url.pathname.startsWith("/api/")) {
        if (!isApiAuthorized(request)) {
          return errorResponse("unauthorized", 401);
        }
        return await handleApi(request, url.pathname, url, store, manager, targets, catalog);
      }
      if (request.method !== "GET" && request.method !== "HEAD") {
        return errorResponse("method not allowed", 405);
      }
      return staticResponse(webDist, url.pathname);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return errorResponse(`server error: ${message.slice(0, 300)}`, 500);
    }
  };
}

export function startServer() {
  const port = Number(process.env["REPLAY_WEB_PORT"] ?? DEFAULT_PORT);
  const hostname = process.env["REPLAY_WEB_HOST"] ?? DEFAULT_HOST;
  assert(Number.isInteger(port) && port > 0 && port <= 65_535, "invalid web port");
  const store = new SessionStore();
  const targets = new TargetStore();
  if (isSourceCheckout()) {
    const host = hostname === "0.0.0.0" || hostname === "::" ? "127.0.0.1" : hostname;
    const urlHost = host.includes(":") ? `[${host}]` : host;
    seedSelfHostTarget(targets, `http://${urlHost}:${port}/`);
  }
  const catalog = new ModelCatalog();
  const manager = new SessionManager(store, { targets, catalog });
  const handler = createHandler({ store, targets, catalog, manager });
  const server = Bun.serve({
    port,
    hostname,
    fetch: handler,
    idleTimeout: SERVER_IDLE_TIMEOUT_SECONDS,
  });
  assert(server.port === port, "server must listen on configured port");
  void manager.recover().catch((error: unknown) => {
    process.stderr.write(`session recovery failed: ${messageOf(error)}\n`);
  });
  process.stdout.write(`Replay web: http://${hostname}:${port}\n`);
  return server;
}

if (import.meta.main) {
  startServer();
}
