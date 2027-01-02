import { z } from "zod";
import { assert } from "../manifest.ts";
import { httpRequestSchema, type HttpRequest } from "./http-request.ts";
import { visibleText, type BrowserSnapshot } from "../core/browser-snapshot.ts";

export class OracleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OracleError";
  }
}

export const DETECTOR_KINDS = [
  "any",
  "page_error",
  "console_error",
  "http_5xx",
  "http_4xx",
  "request_failure",
  "stuck_loading",
] as const;
export type DetectorKind = (typeof DETECTOR_KINDS)[number];

const SERVICE_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;
const PATH_PATTERN = /^\/[^\u0000-\u001f\u007f]{0,499}$/;
const MAX_TEXT_CHARS = 500;
const MAX_COMMAND_CHARS = 2_000;
const ORACLE_CHARS_MAX = 3_000;

const serviceSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(SERVICE_PATTERN)
  .optional();

const responseFields = {
  request: httpRequestSchema,
  text: z.string().min(1).max(MAX_TEXT_CHARS),
};

export const oracleSchema = z.discriminatedUnion("kind", [
  z
    .object({ kind: z.literal("text_present"), text: z.string().min(1).max(MAX_TEXT_CHARS) })
    .strict(),
  z
    .object({ kind: z.literal("text_absent"), text: z.string().min(1).max(MAX_TEXT_CHARS) })
    .strict(),
  z
    .object({ kind: z.literal("url_contains"), text: z.string().min(1).max(MAX_TEXT_CHARS) })
    .strict(),
  z
    .object({ kind: z.literal("url_absent"), text: z.string().min(1).max(MAX_TEXT_CHARS) })
    .strict(),
  z.object({ kind: z.literal("detector"), detector: z.enum(DETECTOR_KINDS) }).strict(),
  z
    .object({
      kind: z.literal("shell_exit_zero"),
      command: z.string().min(1).max(MAX_COMMAND_CHARS),
      service: serviceSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("shell_stdout_contains"),
      command: z.string().min(1).max(MAX_COMMAND_CHARS),
      text: z.string().min(1).max(MAX_TEXT_CHARS),
      service: serviceSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("shell_stdout_absent"),
      command: z.string().min(1).max(MAX_COMMAND_CHARS),
      text: z.string().min(1).max(MAX_TEXT_CHARS),
      service: serviceSchema,
    })
    .strict(),
  z.object({ kind: z.literal("http_response_contains"), ...responseFields }).strict(),
  z.object({ kind: z.literal("http_response_absent"), ...responseFields }).strict(),
  z
    .object({
      kind: z.literal("http_status"),
      path: z.string().min(1).max(500).regex(PATH_PATTERN),
      expectStatus: z.number().int().min(100).max(599),
    })
    .strict(),
  z
    .object({
      kind: z.literal("http_json_equals"),
      path: z.string().min(1).max(500).regex(PATH_PATTERN),
      field: z
        .string()
        .min(1)
        .max(200)
        .regex(/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/),
      value: z.union([z.string().max(500), z.number().finite(), z.boolean()]),
    })
    .strict(),
  z
    .object({
      kind: z.literal("persists_after_reload"),
      text: z.string().min(1).max(MAX_TEXT_CHARS),
      absent: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("mode_parity"),
      referenceMode: z.string().min(1).max(40).regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
      path: z.string().min(1).max(500).regex(PATH_PATTERN),
      field: z
        .string()
        .min(1)
        .max(200)
        .regex(/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/),
      relation: z.enum(["equal", "different"]).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("differential_json"),
      path: z.string().min(1).max(500).regex(PATH_PATTERN),
      field: z
        .string()
        .min(1)
        .max(200)
        .regex(/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/),
      relation: z.enum(["same", "different"]).optional(),
    })
    .strict(),
]);

export type OracleSpec = z.infer<typeof oracleSchema>;

const BROWSER_ORACLES: ReadonlySet<OracleSpec["kind"]> = new Set([
  "text_present", "text_absent", "url_contains", "url_absent", "detector",
  "persists_after_reload",
]);

export function oracleNeedsBrowser(oracle: OracleSpec): boolean {
  assert(oracle.kind.length > 0, "oracle needs a kind");
  assert(BROWSER_ORACLES.size === 6, "browser oracle kinds must stay complete");
  return BROWSER_ORACLES.has(oracle.kind);
}

export function parseOracle(raw: unknown): OracleSpec {
  const parsed = oracleSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const detail = issue === undefined
      ? "invalid oracle"
      : `${issue.path.join(".") || "oracle"}: ${issue.message}`;
    throw new OracleError(detail.slice(0, 300));
  }
  const oracle = parsed.data;
  assert(oracle.kind.length > 0, "parsed oracle must have a kind");
  if (JSON.stringify(oracle).length > ORACLE_CHARS_MAX) throw new OracleError("oracle is too long");
  return oracle;
}

export interface BrowserDetectors {
  readonly consoleErrors: readonly string[];
  readonly pageErrors: readonly string[];
  readonly httpErrors: readonly string[];
  readonly http4xxErrors: readonly string[];
  readonly requestFailures: readonly string[];
  readonly stuckLoading: readonly string[];
}

export function emptyDetectors(): BrowserDetectors {
  assert(DETECTOR_KINDS.length > 0, "detector kinds must exist");
  assert(DETECTOR_KINDS.every((kind) => kind.length > 0), "detector kinds must be named");
  return {
    consoleErrors: [],
    pageErrors: [],
    httpErrors: [],
    http4xxErrors: [],
    requestFailures: [],
    stuckLoading: [],
  };
}

export function detectorIssuesFor(
  detectors: BrowserDetectors,
  kind: DetectorKind,
): readonly string[] {
  assert(DETECTOR_KINDS.includes(kind), "detector kind must be valid");
  if (kind === "page_error") {
    return detectors.pageErrors;
  }
  if (kind === "console_error") {
    return detectors.consoleErrors;
  }
  if (kind === "http_5xx") {
    return detectors.httpErrors;
  }
  if (kind === "http_4xx") {
    return detectors.http4xxErrors;
  }
  if (kind === "request_failure") {
    return detectors.requestFailures;
  }
  if (kind === "stuck_loading") {
    return detectors.stuckLoading;
  }
  return [
    ...detectors.pageErrors,
    ...detectors.consoleErrors,
    ...detectors.httpErrors,
    ...detectors.http4xxErrors,
    ...detectors.requestFailures,
    ...detectors.stuckLoading,
  ];
}

export interface ShellOracleResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly truncated: boolean;
}

export interface HttpOracleResponse {
  readonly status: number;
  readonly body: string;
}

export interface OracleContext {
  readonly snapshot: BrowserSnapshot | null;
  readonly detectors: BrowserDetectors;
  readonly runShell?: (
    command: string,
    service: string | null,
  ) => Promise<ShellOracleResult>;
  readonly sendHttp?: (request: HttpRequest) => Promise<string>;
  readonly fetchHttp?: (path: string) => Promise<HttpOracleResponse | null>;
  readonly fetchMode?: (mode: string, path: string) => Promise<HttpOracleResponse | null>;
  readonly fetchBase?: (path: string) => Promise<HttpOracleResponse | null>;
}

export interface OracleEvaluation {
  readonly passed: boolean;
  readonly blocked: boolean;
  readonly reason: string;
}

function snapshotEvaluation(
  snapshot: BrowserSnapshot | null,
  check: (snapshot: BrowserSnapshot) => boolean,
  success: string,
  failure: string,
): OracleEvaluation {
  assert(success.length > 0 && failure.length > 0, "evaluation reasons must not be empty");
  if (snapshot === null) {
    return { passed: false, blocked: true, reason: "browser snapshot is unavailable" };
  }
  const matched = check(snapshot);
  assert(typeof matched === "boolean", "oracle check must be boolean");
  return { passed: matched, blocked: false, reason: matched ? success : failure };
}

async function responseEvaluation(
  oracle: Extract<OracleSpec, { readonly kind: `http_response_${string}` }>,
  ctx: OracleContext,
): Promise<OracleEvaluation> {
  assert(oracle.text.length > 0, "a response check needs text");
  assert(oracle.request.path.startsWith("/"), "a response check needs an absolute path");
  if (ctx.sendHttp === undefined) {
    return { passed: false, blocked: true, reason: "HTTP requests are unavailable" };
  }
  let answer: string;
  try {
    answer = await ctx.sendHttp(oracle.request);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { passed: false, blocked: true, reason: `request failed: ${reason.slice(0, 300)}` };
  }
  const passed = answer.includes(oracle.text) === (oracle.kind === "http_response_contains");
  const verb = passed ? "matched" : "did not match";
  return { passed, blocked: false, reason: `the response ${verb} the check` };
}

async function shellEvaluation(
  oracle: Extract<OracleSpec, { readonly kind: `shell_${string}` }>,
  ctx: OracleContext,
): Promise<OracleEvaluation> {
  assert(oracle !== null && oracle.kind.length > 0, "shell evaluation needs oracle");
  assert(ctx !== null, "shell evaluation needs context");
  assert(oracle.command.length > 0, "shell oracle needs a command");
  if (ctx.runShell === undefined) {
    return { passed: false, blocked: true, reason: "shell oracle execution is unavailable" };
  }
  let result: ShellOracleResult;
  try {
    result = await ctx.runShell(oracle.command, oracle.service ?? null);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { passed: false, blocked: true, reason: `shell oracle failed: ${reason.slice(0, 300)}` };
  }
  if (result.timedOut) {
    return { passed: false, blocked: false, reason: "shell oracle command timed out" };
  }
  if (oracle.kind === "shell_exit_zero") {
    const passed = result.exitCode === 0;
    return {
      passed,
      blocked: false,
      reason: passed ? "shell command exited 0" : `shell command exited ${result.exitCode}`,
    };
  }
  if (result.exitCode !== 0) {
    return {
      passed: false,
      blocked: false,
      reason: `shell command exited ${result.exitCode}`,
    };
  }
  const found = result.stdout.includes(oracle.text);
  const mustExist = oracle.kind === "shell_stdout_contains";
  const passed = mustExist ? found : !found;
  return {
    passed,
    blocked: false,
    reason: passed ? "shell stdout matched oracle" : "shell stdout did not match oracle",
  };
}

function jsonFieldValue(body: string, field: string): unknown {
  assert(body.length <= 100_000, "JSON body must be bounded");
  assert(field.length > 0 && field.length <= 200, "JSON field must be bounded");
  assert(field.length > 0, "JSON oracle field must not be empty");
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  const segments = field.split(".");
  if (segments.length === 0 || segments.length > 8) {
    return undefined;
  }
  let current: unknown = parsed;
  for (const segment of segments) {
    if (Array.isArray(current)) {
      if (!/^\d{1,6}$/.test(segment)) {
        return undefined;
      }
      const index = Number(segment);
      if (index >= current.length) {
        return undefined;
      }
      current = current[index];
      continue;
    }
    if (typeof current !== "object" || current === null) {
      return undefined;
    }
    if (!Object.prototype.hasOwnProperty.call(current, segment)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

async function httpOracleEvaluation(
  oracle: Extract<OracleSpec, { readonly kind: "http_status" | "http_json_equals" }>,
  ctx: OracleContext,
): Promise<OracleEvaluation> {
  assert(oracle.kind.length > 0, "HTTP oracle needs a kind");
  if (oracle.kind === "http_status") {
    if (ctx.fetchHttp === undefined) {
      return { passed: false, blocked: true, reason: "HTTP oracle execution is unavailable" };
    }
    const status = (await ctx.fetchHttp(oracle.path))?.status ?? null;
    const passed = status === oracle.expectStatus;
    return {
      passed,
      blocked: false,
      reason: status === null
        ? "HTTP oracle request failed"
        : `HTTP status ${status}, expected ${oracle.expectStatus}`,
    };
  }
  if (ctx.fetchHttp === undefined) {
    return { passed: false, blocked: true, reason: "HTTP JSON oracle execution unavailable" };
  }
  const response = await ctx.fetchHttp(oracle.path);
  if (response === null) {
    return { passed: false, blocked: false, reason: "HTTP JSON oracle request failed" };
  }
  if (response.status < 200 || response.status >= 300) {
    return { passed: false, blocked: false, reason: `HTTP status ${response.status}` };
  }
  const actual = jsonFieldValue(response.body, oracle.field);
  const passed = JSON.stringify(actual) === JSON.stringify(oracle.value);
  return {
    passed,
    blocked: false,
    reason: passed
      ? "HTTP JSON field matched oracle"
      : `HTTP JSON field ${oracle.field} did not match expected value`,
  };
}

async function modeParityEvaluation(
  oracle: Extract<OracleSpec, { readonly kind: "mode_parity" }>,
  ctx: OracleContext,
): Promise<OracleEvaluation> {
  assert(oracle.referenceMode.length > 0, "mode parity needs a reference mode");
  if (ctx.fetchHttp === undefined || ctx.fetchMode === undefined) {
    return { passed: false, blocked: true, reason: "mode parity probe is unavailable" };
  }
  const [current, reference] = await Promise.all([
    ctx.fetchHttp(oracle.path),
    ctx.fetchMode(oracle.referenceMode, oracle.path),
  ]);
  if (current === null || reference === null) {
    return { passed: false, blocked: true, reason: "mode parity probe failed" };
  }
  if (
    current.status < 200 || current.status >= 300 ||
    reference.status < 200 || reference.status >= 300
  ) {
    return {
      passed: false,
      blocked: false,
      reason: `mode responses were ${current.status} and ${reference.status}`,
    };
  }
  const left = jsonFieldValue(current.body, oracle.field);
  const right = jsonFieldValue(reference.body, oracle.field);
  const equal = JSON.stringify(left) === JSON.stringify(right);
  const wantEqual = oracle.relation !== "different";
  const passed = wantEqual ? equal : !equal;
  return {
    passed,
    blocked: false,
    reason: passed
      ? `mode parity ${wantEqual ? "matched" : "differed"} for ${oracle.field}`
      : `mode parity mismatch for ${oracle.field}`,
  };
}

async function differentialEvaluation(
  oracle: Extract<OracleSpec, { readonly kind: "differential_json" }>,
  ctx: OracleContext,
): Promise<OracleEvaluation> {
  assert(oracle.path.startsWith("/"), "differential oracle path must be absolute");
  if (ctx.fetchHttp === undefined || ctx.fetchBase === undefined) {
    return { passed: false, blocked: true, reason: "differential base probe is unavailable" };
  }
  const [current, base] = await Promise.all([
    ctx.fetchHttp(oracle.path),
    ctx.fetchBase(oracle.path),
  ]);
  if (current === null || base === null) {
    return { passed: false, blocked: true, reason: "differential probe failed" };
  }
  if (current.status < 200 || current.status >= 300 || base.status < 200 || base.status >= 300) {
    return {
      passed: false,
      blocked: false,
      reason: `differential statuses were ${current.status} and ${base.status}`,
    };
  }
  const left = jsonFieldValue(current.body, oracle.field);
  const right = jsonFieldValue(base.body, oracle.field);
  const equal = JSON.stringify(left) === JSON.stringify(right);
  const wantSame = oracle.relation !== "different";
  const passed = wantSame ? equal : !equal;
  return {
    passed,
    blocked: false,
    reason: passed
      ? `differential ${wantSame ? "matched" : "changed"} for ${oracle.field}`
      : `differential mismatch for ${oracle.field}`,
  };
}

export async function evaluateOracle(
  oracle: OracleSpec,
  ctx: OracleContext,
): Promise<OracleEvaluation> {
  assert(oracle !== null && oracle.kind.length > 0, "oracle evaluation needs oracle");
  assert(ctx !== null && ctx.detectors !== null, "oracle evaluation needs context");
  assert(oracle.kind.length > 0, "oracle must have a kind");
  if (oracle.kind === "text_present") {
    return snapshotEvaluation(
      ctx.snapshot,
      (snapshot) => visibleText(snapshot).includes(oracle.text),
      "visible page matched text",
      "visible page did not contain text",
    );
  }
  if (oracle.kind === "text_absent") {
    return snapshotEvaluation(
      ctx.snapshot,
      (snapshot) => !visibleText(snapshot).includes(oracle.text),
      "visible page did not contain text",
      "visible page contained forbidden text",
    );
  }
  if (oracle.kind === "url_contains") {
    return snapshotEvaluation(
      ctx.snapshot,
      (snapshot) => snapshot.url.includes(oracle.text),
      "page URL matched text",
      "page URL did not contain text",
    );
  }
  if (oracle.kind === "url_absent") {
    return snapshotEvaluation(
      ctx.snapshot,
      (snapshot) => !snapshot.url.includes(oracle.text),
      "page URL did not contain text",
      "page URL contained forbidden text",
    );
  }
  if (oracle.kind === "detector") {
    const issues = detectorIssuesFor(ctx.detectors, oracle.detector);
    const passed = issues.length > 0;
    return {
      passed,
      blocked: false,
      reason: passed
        ? `detector ${oracle.detector} observed ${issues.length} issue(s)`
        : `detector ${oracle.detector} was clean`,
    };
  }
  if (oracle.kind === "http_response_contains" || oracle.kind === "http_response_absent") {
    return responseEvaluation(oracle, ctx);
  }
  if (oracle.kind === "http_status" || oracle.kind === "http_json_equals") {
    return httpOracleEvaluation(oracle, ctx);
  }
  if (oracle.kind === "mode_parity") {
    return modeParityEvaluation(oracle, ctx);
  }
  if (oracle.kind === "differential_json") {
    return differentialEvaluation(oracle, ctx);
  }
  if (oracle.kind === "persists_after_reload") {
    return { passed: false, blocked: true, reason: "a persistence check needs a browser session" };
  }
  return shellEvaluation(oracle, ctx);
}
