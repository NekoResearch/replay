import { assert } from "../manifest.ts";
import type { SourceClaim } from "../core/invariants/derivation.ts";
import type { SourceContext } from "./types.ts";
import { readSourceFile } from "./source.ts";

const MAX_CLAIMS = 64;
const MAX_FILES_READ = 8;
const MAX_SNIPPET_CHARS = 12_000;
const MAX_LINE_CHARS = 300;
const ROUTE_PATTERN =
  /\b(?:app|router|server)\.(get|post|put|patch|delete)\s*\(\s*["'`]([^"'`]{1,200})["'`]/gi;
const ROUTE_DECORATOR_PATTERN =
  /@(?:app|router|blueprint)\.(get|post|put|patch|delete)\s*\(\s*["']([^"']{1,200})["']/gi;
const VALIDATION_PATTERN =
  /\b(required|unique|minLength|maxLength|minimum|maximum|regex|pattern|email|refine)\b/i;
const ROLE_PATTERN =
  /\b(admin|owner|role|permission|authorize|authorise|forbidden|unauthorized)\b/i;
const CONSTRAINT_PATTERN = /\b(unique|not null|primary key|foreign key|check\s*\(|references)\b/i;
const TEST_PATTERN = /\b(expect|assert|describe|it|test)\s*\(/;
const ERROR_PATTERN = /\bthrow new\s+[A-Za-z]*Error\s*\(/;
const BRANCH_PATTERN = /\b(if|else if|switch|case|when)\b|&&|\|\||\?/;
const ENUM_PATTERN = /\benum\b|\boneOf\b|\bin\s*\[/;
const BOUND_PATTERN = /\b(min|max|length|bound|limit)\b|[<>]=?\s*[-A-Za-z0-9_."']+/;

function truncate(value: string, limit: number): string {
  assert(limit > 0, "spec truncate limit must be positive");
  const result = value.replace(/\s+/g, " ").trim().slice(0, limit);
  assert(result.length <= limit, "truncated spec text bounded");
  return result;
}

function claimId(kind: string, index: number): string {
  const id = `${kind}-${String(index + 1).padStart(2, "0")}`;
  assert(id.length > 0, "source claim id must exist");
  return id;
}

function addClaim(claims: SourceClaim[], claim: SourceClaim): void {
  assert(claims.length <= MAX_CLAIMS, "source claim list bounded");
  if (claims.length >= MAX_CLAIMS) return;
  if (claims.some((existing) => existing.kind === claim.kind &&
    existing.subject === claim.subject && existing.statement === claim.statement)) {
    return;
  }
  claims.push(claim);
}

function extractRoutes(
  claims: SourceClaim[],
  text: string,
  path: string,
  provenance: SourceClaim["provenance"],
): void {
  assert(text.length <= MAX_SNIPPET_CHARS, "route snippet must be bounded");
  for (const pattern of [ROUTE_PATTERN, ROUTE_DECORATOR_PATTERN]) {
    for (const match of text.matchAll(pattern)) {
      if (claims.length >= MAX_CLAIMS) break;
      const method = (match[1] ?? "get").toUpperCase();
      const route = match[2] ?? "/";
      addClaim(claims, {
        id: claimId("api", claims.length),
        kind: "api",
        subject: `${method} ${route}`,
        statement: `Changed API route ${method} ${route} must keep its observable contract.`,
        provenance,
        path,
        entryPath: route.startsWith("/") ? route : `/${route}`,
        roleId: null,
        templateId: "differential.api_render",
        formulaText: null,
        confidence: "supported",
      });
    }
  }
}

interface LineClaimRule {
  readonly pattern: RegExp;
  readonly idKind: string;
  readonly build: (
    line: string,
    path: string,
    provenance: SourceClaim["provenance"],
  ) => Omit<SourceClaim, "id">;
}

const LINE_CLAIM_RULES: readonly LineClaimRule[] = [
  {
    pattern: VALIDATION_PATTERN,
    idKind: "field",
    build: (line, path, provenance) => {
      const subject = truncate(line.match(/[A-Za-z_][A-Za-z0-9_]{1,40}/)?.[0] ?? "field", 60);
      return {
        kind: "field",
        subject,
        statement: `Changed validation contract for ${subject} must be enforced at runtime.`,
        provenance,
        path,
        roleId: null,
        templateId: "field.format",
        formulaText: null,
        confidence: "supported",
      };
    },
  },
  {
    pattern: ROLE_PATTERN,
    idKind: "role",
    build: (line, path, provenance) => {
      const role = truncate(line.match(/[A-Za-z_][A-Za-z0-9_-]{1,30}/)?.[0] ?? "role", 40);
      return {
        kind: "role",
        subject: `role boundary in ${path}`,
        statement: `Role guard ${role} in changed code must hold at runtime.`,
        provenance,
        path,
        roleId: role.toLowerCase(),
        templateId: "role_security.operation_permission",
        formulaText: null,
        confidence: "supported",
      };
    },
  },
  {
    pattern: CONSTRAINT_PATTERN,
    idKind: "database",
    build: (line, path) => ({
      kind: "database",
      subject: truncate(line, 100),
      statement: `Database constraint in ${path} must hold for persisted records.`,
      provenance: "database",
      path,
      roleId: null,
      templateId: "field.uniqueness",
      formulaText: null,
      confidence: "supported",
    }),
  },
  {
    pattern: TEST_PATTERN,
    idKind: "schema",
    build: (_line, path) => ({
      kind: "schema",
      subject: `behavior asserted in ${path}`,
      statement: `Behavior asserted by tests in ${path} must match runtime evidence.`,
      provenance: "source",
      path,
      roleId: null,
      templateId: "differential.api_render",
      formulaText: null,
      confidence: "supported",
    }),
  },
  {
    pattern: ERROR_PATTERN,
    idKind: "state",
    build: (_line, path, provenance) => ({
      kind: "state",
      subject: `error path in ${path}`,
      statement: `Error path in ${path} must surface an actionable runtime outcome.`,
      provenance,
      path,
      roleId: null,
      templateId: "temporal.error_clears_or_actionable",
      formulaText: null,
      confidence: "hypothesis",
    }),
  },
  {
    pattern: BRANCH_PATTERN,
    idKind: "branch",
    build: (line, path, provenance) => ({
      kind: "branch",
      subject: `branch in ${path}`,
      statement: `Changed branch condition "${line}" in ${path} must be exercised ` +
        "with both outcomes at runtime.",
      provenance,
      path,
      roleId: null,
      templateId: "differential.source_path",
      formulaText: null,
      confidence: "hypothesis",
    }),
  },
  {
    pattern: ENUM_PATTERN,
    idKind: "field",
    build: (_line, path, provenance) => ({
      kind: "field",
      subject: `enum in ${path}`,
      statement: `Changed finite value set in ${path} must reject values outside the set.`,
      provenance,
      path,
      roleId: null,
      templateId: "field.finite_set",
      formulaText: null,
      confidence: "supported",
    }),
  },
  {
    pattern: BOUND_PATTERN,
    idKind: "field",
    build: (_line, path, provenance) => ({
      kind: "field",
      subject: `bound in ${path}`,
      statement: `Changed bound in ${path} must be enforced at runtime without crashes.`,
      provenance,
      path,
      roleId: null,
      templateId: "field.bounds",
      formulaText: null,
      confidence: "supported",
    }),
  },
];

function extractLines(
  claims: SourceClaim[],
  text: string,
  path: string,
  provenance: SourceClaim["provenance"],
): void {
  assert(text.length <= MAX_SNIPPET_CHARS, "source snippet must be bounded");
  const lines = text.split(/\r?\n/).slice(0, 400);
  for (const raw of lines) {
    if (claims.length >= MAX_CLAIMS) break;
    const line = truncate(raw, MAX_LINE_CHARS);
    if (line.length === 0) continue;
    for (const rule of LINE_CLAIM_RULES) {
      if (claims.length >= MAX_CLAIMS) break;
      if (!rule.pattern.test(line)) continue;
      const fields = rule.build(line, path, provenance);
      addClaim(claims, { id: claimId(rule.idKind, claims.length), ...fields });
    }
  }
}

function changedFileSnippets(source: SourceContext): readonly {
  readonly path: string;
  readonly content: string;
  readonly inDiff: boolean;
}[] {
  assert(source.changedFiles.length <= 30, "changed files bounded");
  const diffFiles = source.changedFiles.filter((path) => source.diff.includes(path));
  const remaining = source.changedFiles.filter((path) => !diffFiles.includes(path));
  const candidates = [...diffFiles, ...remaining].slice(0, MAX_FILES_READ);
  const snippets: Array<{
    readonly path: string;
    readonly content: string;
    readonly inDiff: boolean;
  }> = [];
  for (const path of candidates) {
    try {
      const slice = readSourceFile(source, path, 1);
      snippets.push({
        path,
        content: slice.content.slice(0, MAX_SNIPPET_CHARS),
        inDiff: source.diff.includes(path),
      });
    } catch {
      continue;
    }
  }
  assert(snippets.length <= MAX_FILES_READ, "source snippets bounded");
  return snippets;
}

export function extractSourceClaims(source: SourceContext | null): SourceClaim[] {
  assert(source === null || source.repoRoot.length > 0, "source context must be valid");
  if (source === null) {
    return [];
  }
  const claims: SourceClaim[] = [];
  for (const snippet of changedFileSnippets(source)) {
    const provenance: SourceClaim["provenance"] = snippet.inDiff ? "diff" : "source";
    extractRoutes(claims, snippet.content, snippet.path, provenance);
    extractLines(claims, snippet.content, snippet.path, provenance);
    if (claims.length < MAX_CLAIMS) {
      addClaim(claims, {
        id: claimId("diff", claims.length),
        kind: "diff",
        subject: snippet.path,
        statement: `Changed file ${snippet.path} must preserve intended runtime behavior.`,
        provenance: "diff",
        path: snippet.path,
        roleId: null,
        templateId: "differential.base_head",
        formulaText: null,
        confidence: "hypothesis",
      });
    }
  }
  assert(claims.length <= MAX_CLAIMS, "extracted source claims bounded");
  assert(claims.every((claim) => claim.id.length > 0), "source claims need ids");
  return claims;
}
