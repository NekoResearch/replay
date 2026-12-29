import { assert, ManifestError } from "../manifest.ts";
import { TargetError, UsageError } from "../errors.ts";
import {
  buildTarget,
  captureInTarget,
  downTarget,
  readLogs,
  resetTarget,
  statusTarget,
  upTarget,
} from "../target.ts";
import { readManifest, targetPaths, type TargetPaths } from "../state.ts";
import { parseSinceMs, readTelemetry } from "../telemetry.ts";
import { verifyTarget } from "../verify.ts";
import {
  readVerificationProfile,
  VerificationProfileError,
  writeVerificationProfile,
} from "../verifier/profile.ts";
import { InvariantProfileError } from "../core/invariants/profile.ts";
import {
  InvariantProfileFileError,
  readInvariantProfileLayer,
  resolveInvariantProfile,
  writeInvariantProfileFile,
} from "./invariant-profile.ts";
import { loadRegressions } from "../verifier/regressions.ts";
import { SessionInputError } from "./manager.ts";
import { normalizeRepoRootPath, SourceContextError } from "./source.ts";
import { TargetInputError, type TargetRecord, type TargetStore } from "./targets.ts";

export class RuntimeApiError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "RuntimeApiError";
    this.status = status;
  }
}

interface RuntimeContext {
  readonly target: TargetRecord;
  readonly paths: TargetPaths;
  readonly manifest: ReturnType<typeof readManifest>;
}

const MAX_BODY_BYTES = 64_000;
const MAX_ROOT_CHARS = 500;
const MAX_COMMAND_ARGS = 64;
const MAX_COMMAND_CHARS = 2_000;
const MAX_TAIL = 10_000;
const MAX_TELEMETRY_LIMIT = 5_000;
const DEFAULT_SHELL_TIMEOUT_MS = 20_000;
const MAX_SHELL_TIMEOUT_MS = 60_000;
const MAX_OUTPUT_CHARS = 16_000;

function jsonResponse(value: unknown, status = 200): Response {
  assert(status >= 200 && status <= 599, "runtime API status out of range");
  assert(value !== undefined, "runtime API response must be defined");
  return Response.json(value, { status });
}

function errorResponse(message: string, status: number): Response {
  assert(message.length > 0, "runtime API error message must not be empty");
  return jsonResponse({ error: message.slice(0, 500) }, status);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readOptionalBody(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (text.trim().length === 0) {
    return {};
  }
  if (Buffer.byteLength(text, "utf8") > MAX_BODY_BYTES) {
    throw new RuntimeApiError(`request body exceeds ${MAX_BODY_BYTES} bytes`, 413);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new RuntimeApiError("request body is not valid JSON", 400);
  }
  if (!isRecord(parsed)) {
    throw new RuntimeApiError("request body must be a JSON object", 400);
  }
  return parsed;
}

function optionalString(value: unknown, label: string, maxChars: number): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "string" || value.trim().length === 0 || value.length > maxChars) {
    throw new RuntimeApiError(`${label} must be a bounded non-empty string`, 400);
  }
  assert(value.length <= maxChars, "runtime string input must stay bounded");
  return value.trim();
}

function optionalInteger(
  value: unknown,
  label: string,
  min: number,
  max: number,
): number | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new RuntimeApiError(`${label} must be an integer in [${min}, ${max}]`, 400);
  }
  assert(value >= min && value <= max, "runtime integer input bounded");
  return value;
}

function resolveRoot(
  target: TargetRecord,
  body: Record<string, unknown> | null,
  url: URL,
): string {
  const bodyRoot = body === null ? null : optionalString(body["root"], "root", MAX_ROOT_CHARS);
  const queryRoot = optionalString(url.searchParams.get("root"), "root", MAX_ROOT_CHARS);
  const raw = queryRoot ?? bodyRoot ?? target.repoRoot;
  if (raw === null) {
    throw new RuntimeApiError(
      "target has no repoRoot; update it with repoRoot or pass root",
      400,
    );
  }
  let normalized: string;
  try {
    normalized = normalizeRepoRootPath(raw);
  } catch (error) {
    if (error instanceof SourceContextError) {
      throw new RuntimeApiError(error.message, 400);
    }
    throw error;
  }
  assert(normalized.length > 0, "resolved runtime root must not be empty");
  return normalized;
}

function contextFor(target: TargetRecord, root: string): RuntimeContext {
  const paths = targetPaths(root);
  const manifest = readManifest(paths);
  assert(paths.root.length > 0 && manifest.id.length > 0, "runtime context must be valid");
  return { target, paths, manifest };
}

function readInstanceName(args: Record<string, unknown>, fallback: string): string {
  const raw = args["name"];
  if (raw === undefined || raw === null) {
    return fallback;
  }
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 32) {
    throw new RuntimeApiError("name must be an instance name", 400);
  }
  assert(/^[a-z0-9][a-z0-9-]{0,31}$/.test(raw), "runtime instance name must be valid");
  return raw;
}

function readCommand(body: Record<string, unknown>): string[] {
  const raw = body["command"];
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_COMMAND_ARGS) {
    throw new RuntimeApiError(`command must be an array of 1 to ${MAX_COMMAND_ARGS} strings`, 400);
  }
  const command: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || item.length > MAX_COMMAND_CHARS || item.includes("\u0000")) {
      throw new RuntimeApiError("command entries must be bounded strings without NUL", 400);
    }
    command.push(item);
  }
  assert(command.length >= 1 && command.length <= MAX_COMMAND_ARGS, "command bounded");
  return command;
}

function queryInteger(url: URL, key: string, fallback: number, max: number): number {
  const raw = url.searchParams.get(key);
  if (raw === null) {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new RuntimeApiError(`${key} must be an integer in [1, ${max}]`, 400);
  }
  assert(value >= 1 && value <= max, "query integer bounded");
  return value;
}

function handleProfile(
  method: string,
  context: RuntimeContext,
  body: Record<string, unknown>,
): Response {
  if (method === "GET") {
    return jsonResponse({ profile: readVerificationProfile(context.paths.root) });
  }
  if (method === "PUT" || method === "POST") {
    return jsonResponse({ profile: writeVerificationProfile(context.paths.root, body) });
  }
  return errorResponse("method not allowed", 405);
}

function handleInvariantProfile(
  method: string,
  context: RuntimeContext,
  body: Record<string, unknown>,
): Response {
  if (method === "GET") {
    const profile = readInvariantProfileLayer(context.paths.root);
    const binding = resolveInvariantProfile(context.paths.root, null);
    return jsonResponse({
      profile,
      effective: binding.config,
      id: binding.id,
      revision: binding.revision,
      hash: binding.hash,
      source: binding.source,
    });
  }
  if (method === "PUT" || method === "POST") {
    const profile = writeInvariantProfileFile(context.paths.root, body);
    const binding = resolveInvariantProfile(context.paths.root, null);
    return jsonResponse({
      profile,
      id: binding.id,
      revision: binding.revision,
      hash: binding.hash,
      source: binding.source,
    });
  }
  return errorResponse("method not allowed", 405);
}

async function handleLifecycle(
  method: string,
  action: string,
  body: Record<string, unknown>,
  context: RuntimeContext,
): Promise<Response | null> {
  if (method !== "POST") {
    return null;
  }
  if (action === "build") {
    const result = await buildTarget(context.paths, context.manifest);
    return jsonResponse({ targetId: context.manifest.id, ...result });
  }
  if (action === "up") {
    const result = await upTarget(context.paths, context.manifest, {
      name: readInstanceName(body, "default"),
      port: optionalInteger(body["port"], "port", 1024, 65_535),
      skipBuild: body["skipBuild"] === true,
      mode: optionalString(body["mode"], "mode", 40),
    });
    return jsonResponse({ created: result.created, ...result.state });
  }
  if (action === "down") {
    const destroyed = await downTarget(context.paths, context.manifest, {
      name: readInstanceName(body, "default"),
      all: body["all"] === true,
    });
    return jsonResponse({ destroyed });
  }
  if (action === "reset") {
    const result = await resetTarget(
      context.paths,
      context.manifest,
      readInstanceName(body, "default"),
    );
    return jsonResponse({ resetMs: result.resetMs, ...result.state });
  }
  if (action === "verify") {
    return jsonResponse(await verifyTarget(context.paths, context.manifest, {
      mode: optionalString(body["mode"], "mode", 40),
    }));
  }
  return null;
}

async function handleExec(
  body: Record<string, unknown>,
  context: RuntimeContext,
): Promise<Response> {
  const result = await captureInTarget(
    context.paths,
    context.manifest,
    readInstanceName(body, "default"),
    {
      service: optionalString(body["service"], "service", 64),
      command: readCommand(body),
      timeoutMs: optionalInteger(body["timeoutMs"], "timeoutMs", 1_000, MAX_SHELL_TIMEOUT_MS) ??
        DEFAULT_SHELL_TIMEOUT_MS,
      outputCharsMax: optionalInteger(
        body["outputCharsMax"],
        "outputCharsMax",
        1,
        MAX_OUTPUT_CHARS,
      ) ?? MAX_OUTPUT_CHARS,
    },
  );
  return jsonResponse(result);
}

async function handleLogs(url: URL, context: RuntimeContext): Promise<Response> {
  const name = readInstanceName({ name: url.searchParams.get("name") }, "default");
  const service = optionalString(url.searchParams.get("service"), "service", 64);
  const text = await readLogs(context.paths, context.manifest, name, {
    tail: queryInteger(url, "tail", 100, MAX_TAIL),
    service,
  });
  return jsonResponse({ text });
}

function handleTelemetry(url: URL, context: RuntimeContext): Response {
  const name = readInstanceName({ name: url.searchParams.get("name") }, "default");
  const sinceRaw = url.searchParams.get("since");
  const sinceMs = parseSinceMs(sinceRaw);
  if (sinceRaw !== null && sinceMs === null) {
    throw new RuntimeApiError("since must be epoch ms or ISO timestamp", 400);
  }
  const result = readTelemetry(context.paths, context.manifest, name, {
    service: optionalString(url.searchParams.get("service"), "service", 64),
    kind: optionalString(url.searchParams.get("kind"), "kind", 64),
    sinceMs,
    limit: queryInteger(url, "limit", 200, MAX_TELEMETRY_LIMIT),
  });
  return jsonResponse(result);
}

async function handleAction(
  method: string,
  url: URL,
  action: string,
  body: Record<string, unknown>,
  context: RuntimeContext,
): Promise<Response | null> {
  if (action === "exec" && method === "POST") {
    return handleExec(body, context);
  }
  if (action === "logs" && method === "GET") {
    return handleLogs(url, context);
  }
  if (action === "telemetry" && method === "GET") {
    return handleTelemetry(url, context);
  }
  const lifecycle = await handleLifecycle(method, action, body, context);
  if (lifecycle !== null) {
    return lifecycle;
  }
  return null;
}

function mapRuntimeError(error: unknown): Response {
  if (error instanceof RuntimeApiError) {
    return errorResponse(error.message, error.status);
  }
  if (
    error instanceof SessionInputError ||
    error instanceof TargetInputError ||
    error instanceof VerificationProfileError ||
    error instanceof InvariantProfileError ||
    error instanceof InvariantProfileFileError ||
    error instanceof ManifestError ||
    error instanceof UsageError ||
    error instanceof TargetError ||
    error instanceof SourceContextError
  ) {
    return errorResponse(error.message, 400);
  }
  throw error;
}

export async function handleTargetAuxApi(
  request: Request,
  url: URL,
  pathname: string,
  targets: TargetStore,
): Promise<Response | null> {
  const match = /^\/api\/targets\/([a-z0-9-]+)\/(.+)$/.exec(pathname);
  if (match === null) {
    return null;
  }
  const target = targets.get(match[1] ?? "");
  if (target === null) {
    return errorResponse("target not found", 404);
  }
  const rest = match[2] ?? "";
  const method = request.method;
  assert(method.length > 0, "runtime API method must be present");
  try {
    if (rest === "profile") {
      const body = method === "PUT" || method === "POST" ? await readOptionalBody(request) : null;
      const root = resolveRoot(target, body, url);
      return handleProfile(method, contextFor(target, root), body ?? {});
    }
    if (rest === "invariant-profile") {
      const body = method === "PUT" || method === "POST" ? await readOptionalBody(request) : null;
      const root = resolveRoot(target, body, url);
      return handleInvariantProfile(method, contextFor(target, root), body ?? {});
    }
    if (rest === "regressions" && method === "GET") {
      const root = resolveRoot(target, null, url);
      return jsonResponse({ regressions: loadRegressions(root) });
    }
    if (rest === "runtime/instances" && method === "GET") {
      const root = resolveRoot(target, null, url);
      const context = contextFor(target, root);
      const name = url.searchParams.get("name");
      const reports = await statusTarget(
        context.paths,
        context.manifest,
        name === null ? null : optionalString(name, "name", 32),
      );
      return jsonResponse({ reports });
    }
    if (!rest.startsWith("runtime/")) {
      return null;
    }
    const body = method === "POST" || method === "PUT" ? await readOptionalBody(request) : {};
    const root = resolveRoot(target, body, url);
    const context = contextFor(target, root);
    const suffix = rest.slice("runtime/".length);
    const action = suffix.split("/")[0] ?? "";
    const response = await handleAction(method, url, action, body, context);
    return response ?? errorResponse("not found", 404);
  } catch (error) {
    return mapRuntimeError(error);
  }
}
