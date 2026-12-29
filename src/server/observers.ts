import type { Page } from "playwright-core";
import { assert } from "../manifest.ts";
import type { DataValue } from "../core/invariants/expression.ts";
import type { SymbolExtractor } from "../core/invariants/profile.ts";

export interface NetworkResponseRecord {
  readonly url: string;
  readonly path: string;
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export interface NamedSymbolExtractor {
  readonly name: string;
  readonly extractor: SymbolExtractor;
}

interface PageExtractionInput {
  readonly specs: readonly NamedSymbolExtractor[];
  readonly pageUrl: string;
}

const MAX_EXTRACTORS = 128;
const MAX_BODY_CHARS = 100_000;
const MAX_RESPONSE_RECORDS = 32;

function resolveJsonPointer(
  body: string,
  pointer: string | null | undefined,
): DataValue | undefined {
  assert(body.length <= MAX_BODY_CHARS, "network body must be bounded");
  assert(typeof pointer !== "string" || pointer.length <= 300, "JSON pointer must be bounded");
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (pointer === undefined || pointer === null || pointer.length === 0 ||
    pointer === "/" || pointer === ".") {
    return parsed as DataValue;
  }
  const segments = pointer.startsWith("/")
    ? pointer.slice(1).split("/").map((part) => part.replace(/~1/g, "/").replace(/~0/g, "~"))
    : pointer.split(".");
  if (segments.length === 0 || segments.length > 16) return undefined;
  let current: unknown = parsed;
  for (const segment of segments) {
    if (Array.isArray(current)) {
      if (!/^\d{1,6}$/.test(segment)) return undefined;
      current = current[Number(segment)];
      continue;
    }
    if (typeof current !== "object" || current === null) return undefined;
    if (!Object.hasOwn(current, segment)) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current as DataValue;
}

function matchResponse(
  responses: readonly NetworkResponseRecord[],
  extractor: SymbolExtractor,
): NetworkResponseRecord | null {
  assert(responses.length <= MAX_RESPONSE_RECORDS, "response cache must be bounded");
  assert(extractor !== null && extractor.from.length > 0, "response match needs extractor");
  assert(responses.length >= 0, "response list must exist");
  let matcher: ((response: NetworkResponseRecord) => boolean) | null = null;
  if (extractor.path !== undefined && extractor.path !== null) {
    const target = extractor.path;
    matcher = (response) => response.path === target || response.path.startsWith(`${target}?`) ||
      response.path.endsWith(target);
  }
  if (extractor.urlPattern !== undefined && extractor.urlPattern !== null) {
    let pattern: RegExp;
    try {
      pattern = new RegExp(extractor.urlPattern);
    } catch {
      return null;
    }
    const previous = matcher;
    matcher = (response) => pattern.test(response.url) &&
      (previous === null || previous(response));
  }
  if (matcher === null) return null;
  for (let index = responses.length - 1; index >= 0; index -= 1) {
    const response = responses[index];
    if (response !== undefined && matcher(response)) return response;
  }
  return null;
}

export function extractNetworkSymbols(
  extractors: Readonly<Record<string, SymbolExtractor>>,
  responses: readonly NetworkResponseRecord[],
): Record<string, DataValue> {
  assert(extractors !== null && typeof extractors === "object", "extractors must be an object");
  assert(responses.length <= MAX_RESPONSE_RECORDS, "network responses must stay bounded");
  assert(MAX_EXTRACTORS > 0, "extractor limit must be positive");
  const names = Object.keys(extractors);
  if (names.length > MAX_EXTRACTORS) {
    throw new Error(`extractor count exceeds ${MAX_EXTRACTORS}`);
  }
  const output: Record<string, DataValue> = {};
  for (const name of names) {
    const extractor = extractors[name];
    if (extractor === undefined) continue;
    if (extractor.from !== "network" && extractor.from !== "json" &&
      extractor.from !== "header") {
      continue;
    }
    const response = matchResponse(responses, extractor);
    if (response === null) continue;
    let value: DataValue | undefined;
    if (extractor.from === "header") {
      const headerName = (extractor.header ?? extractor.path ?? "").toLowerCase();
      value = response.headers[headerName];
    } else if (extractor.from === "json") {
      value = resolveJsonPointer(response.body, extractor.jsonPointer ?? extractor.path ?? null);
    } else {
      value = resolveJsonPointer(response.body, null);
      if (value === undefined) value = response.body.slice(0, 2_000);
    }
    if (value !== undefined) output[name] = value;
  }
  assert(Object.keys(output).length <= MAX_EXTRACTORS, "extracted network symbols bounded");
  return output;
}

interface PageEnvironmentInput {
  readonly specs: readonly NamedSymbolExtractor[];
  readonly pageUrl: string;
}

function pageEnvironmentRunner(input: PageEnvironmentInput): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  const url = new URL(input.pageUrl);
  for (const spec of input.specs) {
    const ex = spec.extractor;
    if (ex.from === "literal") {
      if (ex.value !== undefined) output[spec.name] = ex.value;
      continue;
    }
    if (ex.from === "url") {
      const pattern = ex.urlPattern ?? ex.path;
      if (pattern === undefined || pattern === null) {
        output[spec.name] = { href: url.href, pathname: url.pathname, search: url.search };
        continue;
      }
      try {
        const match = new RegExp(pattern).exec(url.href);
        if (match !== null) output[spec.name] = match[1] ?? match[0];
      } catch {
        continue;
      }
      continue;
    }
    if (ex.from === "storage") {
      const key = ex.storageKey ?? ex.path;
      if (key === undefined || key === null) continue;
      const value = window.localStorage.getItem(key) ?? window.sessionStorage.getItem(key);
      if (value !== null) output[spec.name] = value;
    }
  }
  return output;
}

function pageAriaGeometryRunner(input: PageExtractionInput): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  const coerce = (type: string, raw: unknown, node?: Element | null): unknown => {
    if (type === "boolean" && node instanceof HTMLInputElement) return node.checked;
    const text = (raw === null || raw === undefined ? "" : String(raw)).trim().slice(0, 2_000);
    if (type === "number" || type === "integer" || type === "money") {
      const value = Number(text.replace(/[^0-9eE+.-]/g, ""));
      return Number.isFinite(value) ? value : undefined;
    }
    return type === "boolean" ? text.toLowerCase() === "true" : text;
  };
  const implicitRole = (node: Element): string => {
    const explicit = (node.getAttribute("role") ?? "").trim();
    if (explicit.length > 0) return explicit;
    const tag = node.tagName.toLowerCase();
    const roles: Record<string, string> = {
      button: "button", summary: "button", select: "combobox", textarea: "textbox",
      nav: "navigation", main: "main", form: "form", table: "table",
    };
    const known = roles[tag];
    if (known !== undefined) return known;
    if (tag === "a") return node.hasAttribute("href") ? "link" : "";
    if (tag === "img") return node.hasAttribute("alt") ? "img" : "";
    if (tag !== "input") return "";
    const type = (node.getAttribute("type") ?? "text").toLowerCase();
    if (type === "checkbox" || type === "radio") return type;
    return type === "submit" || type === "button" || type === "reset" ? "button" : "textbox";
  };
  const accessibleLabel = (node: Element): string => {
    const aria = (node.getAttribute("aria-label") ?? "").trim();
    if (aria.length > 0) return aria;
    const labelledBy = (node.getAttribute("aria-labelledby") ?? "").trim();
    if (labelledBy.length > 0) {
      const label = labelledBy.split(/\s+/).slice(0, 4)
        .map((id) => document.getElementById(id)?.textContent ?? "").join(" ").trim();
      if (label.length > 0) return label;
    }
    const fallback = ["title", "placeholder"]
      .map((attribute) => (node.getAttribute(attribute) ?? "").trim())
      .find((value) => value.length > 0);
    return fallback ?? (node.textContent ?? "").trim();
  };
  const geometry = (ex: PageExtractionInput["specs"][number]["extractor"]): unknown => {
    const rect = document.querySelector(ex.selector ?? "")?.getBoundingClientRect();
    return rect === undefined ? undefined
      : { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  };
  for (const spec of input.specs) {
    const ex = spec.extractor;
    if (ex.from === "geometry") {
      const rect = geometry(ex);
      if (rect !== undefined) output[spec.name] = rect;
      continue;
    }
    if (ex.from !== "aria") continue;
    const selector = "[role], [aria-label], [aria-labelledby], button, a, input, select, " +
      "textarea, img, nav, main, form, table";
    const nodes = Array.from(document.querySelectorAll(selector)).slice(0, 500);
    const node = nodes.find((candidate) =>
      (ex.role === undefined || ex.role === null || implicitRole(candidate) === ex.role) &&
      (ex.label === undefined || ex.label === null ||
        accessibleLabel(candidate).includes(ex.label))
    );
    if (node === undefined) continue;
    const raw = ex.attribute == null ? node.textContent : node.getAttribute(ex.attribute);
    const value = coerce(ex.type, raw, node);
    if (value !== undefined) output[spec.name] = value;
  }
  return output;
}

function pageDomRunner(input: PageExtractionInput): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  const coerce = (type: string, raw: unknown, node?: Element | null): unknown => {
    if (type === "boolean" && node instanceof HTMLInputElement) return node.checked;
    const text = (raw === null || raw === undefined ? "" : String(raw)).trim()
      .slice(0, 2_000);
    if (type === "number" || type === "integer" || type === "money") {
      const value = Number(text.replace(/[^0-9eE+.-]/g, ""));
      return Number.isFinite(value) ? value : undefined;
    }
    if (type === "boolean") return text.toLowerCase() === "true";
    return text;
  };
  for (const spec of input.specs) {
    const ex = spec.extractor;
    if (ex.from !== "dom" || ex.selector === null || ex.selector === undefined) continue;
    const nodes = Array.from(document.querySelectorAll(ex.selector)).slice(0, 500);
    if (nodes.length === 0) continue;
    const nodeValue = (node: Element): unknown => {
      const names = Object.keys(ex.fields ?? {}).slice(0, 16);
      if (names.length === 0) {
        const attribute = ex.attribute;
        const raw = attribute === null || attribute === undefined
          ? node.textContent
          : node.getAttribute(attribute);
        return coerce(ex.type, raw, node);
      }
      const record: Record<string, unknown> = {};
      for (const name of names) {
        const field = ex.fields?.[name];
        if (field === undefined) continue;
        const child = field.selector === null || field.selector === undefined
          ? node
          : node.querySelector(field.selector);
        if (child === null) continue;
        const attribute = field.attribute;
        const raw = attribute === null || attribute === undefined
          ? child.textContent
          : child.getAttribute(attribute);
        const value = coerce(field.type, raw, child);
        if (value !== undefined) record[name] = value;
      }
      return record;
    };
    if (ex.type === "collection" || nodes.length > 1) {
      output[spec.name] = nodes.map(nodeValue);
      continue;
    }
    const first = nodes[0];
    if (first !== undefined) output[spec.name] = nodeValue(first);
  }
  return output;
}

export function serializeSymbolExtractorSpecs(
  extractors: Readonly<Record<string, SymbolExtractor>>,
): NamedSymbolExtractor[] {
  assert(extractors !== null && typeof extractors === "object", "serialized specs need input");
  assert(extractors !== null && typeof extractors === "object", "specs need extractor object");
  const specs = Object.entries(extractors).slice(0, MAX_EXTRACTORS).map(([name, extractor]) => ({
    name,
    extractor,
  }));
  assert(specs.length <= MAX_EXTRACTORS, "serialized specs bounded");
  return specs;
}

export async function extractBrowserSymbols(
  page: Page,
  extractors: Readonly<Record<string, SymbolExtractor>>,
  responses: readonly NetworkResponseRecord[],
): Promise<Record<string, DataValue>> {
  assert(page !== null && typeof page === "object", "page must exist for extraction");
  assert(Array.isArray(responses) && responses.length <= MAX_RESPONSE_RECORDS,
    "extraction responses must be bounded");
  assert(extractors !== null && typeof extractors === "object", "extraction needs extractors");
  const extractorNames = Object.keys(extractors);
  if (extractorNames.length > MAX_EXTRACTORS) {
    throw new Error(`extractor count exceeds ${MAX_EXTRACTORS}`);
  }
  if (extractorNames.length === 0) return {};
  const specs = serializeSymbolExtractorSpecs(extractors);
  const environmentSymbols = await page.evaluate(pageEnvironmentRunner, {
    specs,
    pageUrl: page.url(),
  });
  const ariaSymbols = await page.evaluate(pageAriaGeometryRunner, {
    specs,
    pageUrl: page.url(),
  });
  const domSymbols = await page.evaluate(pageDomRunner, {
    specs,
    pageUrl: page.url(),
  });
  const networkSymbols = extractNetworkSymbols(extractors, responses);
  const combined: Record<string, DataValue> = {
    ...environmentSymbols,
    ...ariaSymbols,
    ...domSymbols,
    ...networkSymbols,
  } as Record<string, DataValue>;
  assert(Object.keys(combined).length <= MAX_EXTRACTORS, "combined symbols bounded");
  return combined;
}

export function truncateNetworkBody(body: string): string {
  assert(typeof body === "string", "network body must be text");
  assert(MAX_BODY_CHARS > 0, "network body limit must be positive");
  assert(Number.isInteger(MAX_BODY_CHARS), "network body limit must be an integer");
  const bounded = body.length > MAX_BODY_CHARS ? body.slice(0, MAX_BODY_CHARS) : body;
  assert(bounded.length <= MAX_BODY_CHARS, "network body truncated within bound");
  return bounded;
}

export function pushResponseRecord(
  records: NetworkResponseRecord[],
  record: NetworkResponseRecord,
): void {
  assert(Array.isArray(records), "response record list must be an array");
  assert(record !== null && record.url.length > 0, "response record needs a URL");
  assert(record.status >= 100 && record.status <= 599, "response status must be valid HTTP");
  assert(MAX_RESPONSE_RECORDS > 0, "response record limit must be positive");
  assert(records.length <= MAX_RESPONSE_RECORDS, "response cache bounded before push");
  records.push(record);
  while (records.length > MAX_RESPONSE_RECORDS) records.shift();
  assert(records.length <= MAX_RESPONSE_RECORDS, "response cache bounded after push");
}
