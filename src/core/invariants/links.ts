import { assert } from "../../manifest.ts";
import type { DiscoveryArm } from "../arms.ts";

export type CrossLensMatch = "oracle" | "invariant" | "title" | "title_tokens";

export interface CrossLensFindingRecord {
  readonly sessionId: string;
  readonly groupId: string;
  readonly arm: DiscoveryArm;
  readonly findingId: string;
  readonly title: string;
  readonly oracleSignature: string | null;
  readonly invariantId: string | null;
}

export interface CrossLensLink {
  readonly groupId: string;
  readonly blackBoxSessionId: string;
  readonly whiteBoxSessionId: string;
  readonly blackBoxFindingId: string;
  readonly whiteBoxFindingId: string;
  readonly match: CrossLensMatch;
  readonly confidence: number;
}

export const CROSS_LENS_LINKS_MAX = 64;
const TITLE_CHARS_MAX = 200;
const SIGNATURE_CHARS_MAX = 3_000;
const TOKEN_CHARS_MIN = 3;

function normalizeTitle(title: string): string {
  assert(title.length <= TITLE_CHARS_MAX * 2, "finding title input must be bounded");
  const normalized = title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()
    .slice(0, TITLE_CHARS_MAX);
  assert(normalized.length <= TITLE_CHARS_MAX, "normalized title must stay bounded");
  return normalized;
}

function titleTokens(normalized: string): ReadonlySet<string> {
  assert(normalized.length <= TITLE_CHARS_MAX, "token title must stay bounded");
  const tokens = new Set(normalized.split(" ").filter((token) =>
    token.length >= TOKEN_CHARS_MIN
  ));
  assert(tokens.size <= TITLE_CHARS_MAX, "title token set must stay bounded");
  return tokens;
}

function tokenOverlap(left: string, right: string): number {
  assert(left.length > 0 || right.length > 0, "token overlap needs title input");
  const leftTokens = titleTokens(left);
  const rightTokens = titleTokens(right);
  if (leftTokens.size === 0 || rightTokens.size === 0) return 0;
  let intersection = 0;
  for (const token of leftTokens) {
    if (rightTokens.has(token)) intersection += 1;
  }
  const union = leftTokens.size + rightTokens.size - intersection;
  const score = union === 0 ? 0 : intersection / union;
  assert(score >= 0 && score <= 1, "token overlap must be normalized");
  return score;
}

function matchFindings(
  black: CrossLensFindingRecord,
  white: CrossLensFindingRecord,
): { readonly match: CrossLensMatch; readonly confidence: number } | null {
  assert(black.arm === "black-box" && white.arm === "white-box", "arms must be ordered");
  if (black.invariantId !== null && white.invariantId !== null &&
    black.invariantId === white.invariantId) {
    return { match: "invariant", confidence: 1 };
  }
  if (black.oracleSignature !== null && white.oracleSignature !== null &&
    black.oracleSignature.length <= SIGNATURE_CHARS_MAX &&
    white.oracleSignature.length <= SIGNATURE_CHARS_MAX &&
    black.oracleSignature === white.oracleSignature) {
    return { match: "oracle", confidence: 1 };
  }
  const left = normalizeTitle(black.title);
  const right = normalizeTitle(white.title);
  if (left.length > 0 && left === right) return { match: "title", confidence: 0.8 };
  const overlap = tokenOverlap(left, right);
  if (overlap >= 0.6) return { match: "title_tokens", confidence: Math.round(overlap * 100) / 100 };
  return null;
}

export function linkCrossLensFindings(
  findings: readonly CrossLensFindingRecord[],
): readonly CrossLensLink[] {
  assert(findings.length <= 256, "cross-lens finding input must be bounded");
  const black = findings.filter((finding) => finding.arm === "black-box");
  const white = findings.filter((finding) => finding.arm === "white-box");
  assert(black.length + white.length === findings.length, "finding arms must be declared");
  const links: CrossLensLink[] = [];
  for (const left of black) {
    for (const right of white) {
      if (links.length >= CROSS_LENS_LINKS_MAX) break;
      if (left.groupId !== right.groupId) continue;
      const matched = matchFindings(left, right);
      if (matched === null) continue;
      links.push({
        groupId: left.groupId,
        blackBoxSessionId: left.sessionId,
        whiteBoxSessionId: right.sessionId,
        blackBoxFindingId: left.findingId,
        whiteBoxFindingId: right.findingId,
        match: matched.match,
        confidence: matched.confidence,
      });
    }
  }
  links.sort((left, right) =>
    right.confidence - left.confidence ||
    left.groupId.localeCompare(right.groupId) ||
    left.blackBoxFindingId.localeCompare(right.blackBoxFindingId) ||
    left.whiteBoxFindingId.localeCompare(right.whiteBoxFindingId)
  );
  assert(links.length <= CROSS_LENS_LINKS_MAX, "cross-lens links must stay bounded");
  assert(links.every((link) => link.confidence > 0 && link.confidence <= 1), "link confidence");
  return links;
}
