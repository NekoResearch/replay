import { z } from "zod";
import { assert } from "../manifest.ts";
import { readBoundedHttpBody } from "./http-oracle.ts";

export const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
const HEADERS_MAX = 20;
const TIMEOUT_MS = 20_000;
const SHOWN_HEADERS = ["content-type", "location", "retry-after", "allow"] as const;

export const httpRequestSchema = z.object({
  method: z.enum(HTTP_METHODS),
  path: z.string().min(1).max(2_000).regex(/^\/[^\u0000-\u001f\u007f]*$/)
    .describe("Path with its query, like /api/items?limit=2"),
  headers: z.record(
    z.string().regex(/^[A-Za-z0-9-]{1,64}$/), z.string().max(2_000).regex(/^[^\r\n\u0000]*$/),
  ).refine((value) => Object.keys(value).length <= HEADERS_MAX, "has too many headers").optional(),
  body: z.string().max(8_000).optional(),
}).strict();
export type HttpRequest = z.infer<typeof httpRequestSchema>;

export async function sendHttp(
  targetUrl: string,
  request: HttpRequest,
  signal: AbortSignal,
): Promise<string> {
  const { origin } = new URL(targetUrl);
  const url = new URL(request.path, origin);
  if (url.origin !== origin) throw new Error("a request must stay on the target application");
  assert(request.path.startsWith("/"), "a request needs an absolute path");
  const response = await fetch(url, {
    method: request.method, redirect: "manual",
    signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
    ...(request.headers === undefined ? {} : { headers: request.headers }),
    ...(request.body === undefined || request.method === "GET" ? {} : { body: request.body }),
  });
  assert(response.status >= 100, "an answer has an HTTP status");
  const headers = SHOWN_HEADERS.flatMap((name) => {
    const value = response.headers.get(name);
    return value === null ? [] : [`${name}: ${value.slice(0, 500)}`];
  });
  const body = await readBoundedHttpBody(response);
  return [`HTTP ${response.status}`, ...headers, "", body].join("\n");
}

export function requestOfStep(
  args: Readonly<Record<string, string | number | boolean>>,
): HttpRequest {
  const { headers, ...rest } = args;
  assert(Object.keys(args).length <= 8, "step arguments must stay bounded");
  const parsed: unknown = headers === undefined ? undefined : JSON.parse(String(headers));
  const request = httpRequestSchema.parse(
    parsed === undefined ? rest : { ...rest, headers: parsed },
  );
  assert(request.path.startsWith("/"), "a parsed request has an absolute path");
  return request;
}

export function stepArgsOf(request: HttpRequest): Record<string, string> {
  const { headers, ...rest } = request;
  assert(rest.method.length > 0, "a request has a method");
  const args = { ...rest, ...(headers === undefined ? {} : { headers: JSON.stringify(headers) }) };
  assert(Object.keys(args).length <= 4, "a request has at most four arguments");
  return args as Record<string, string>;
}
