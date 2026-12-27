import { assert } from "../src/manifest.ts";
import type { EvalCase, EvalCategory, EvalDifficulty } from "./types.ts";
import { BACKEND_CASES } from "./cases/backend.ts";
import { FRONTEND_CASES } from "./cases/frontend.ts";
import { CLI_CASES } from "./cases/cli.ts";
import { DATABASE_CASES } from "./cases/database.ts";
import { FULLSTACK_CASES } from "./cases/fullstack.ts";
import { DISTRIBUTED_CASES } from "./cases/distributed.ts";
import { COMBINED_CASES } from "./cases/combined.ts";
import { REQUIREMENTS } from "./cases/requirements.ts";

export const EVAL_VERSION = 1;
export const EVAL_CATEGORIES: readonly EvalCategory[] = [
  "backend",
  "frontend",
  "cli",
  "database",
  "fullstack",
  "distributed",
  "combined",
];
export const EVAL_DIFFICULTIES: readonly EvalDifficulty[] = [
  "easy",
  "medium",
  "hard",
  "super-hard",
];
export const EVAL_CASES_PER_CATEGORY = 10;

export const EVAL_CASES: readonly EvalCase[] = [
  ...BACKEND_CASES,
  ...FRONTEND_CASES,
  ...CLI_CASES,
  ...DATABASE_CASES,
  ...FULLSTACK_CASES,
  ...DISTRIBUTED_CASES,
  ...COMBINED_CASES,
];

function assertCaseShape(item: EvalCase): void {
  assert(item.id.length > 0 && item.id.length <= 80, "eval case id must be bounded");
  assert(item.scenario.length > 0 && item.scenario.length <= 80, "eval scenario must be bounded");
  assert(item.title.length > 0 && item.title.length <= 200, "eval title must be bounded");
  assert(item.claims.length >= 1 && item.claims.length <= 12, "eval claims must be bounded");
  const claimIds = item.claims.map((claim) => claim.id);
  assert(new Set(claimIds).size === claimIds.length, `duplicate claim id in ${item.id}`);
  assert(item.expectedBugFailing.length >= 1, `eval case ${item.id} needs a bug failure`);
  assert(
    item.expectedBugFailing.every((id) => claimIds.includes(id)),
    `eval case ${item.id} bug failures must name claims`,
  );
  assert(!(item.smoke && item.split === "holdout"), "smoke cases must belong to dev split");
}

export function validateCatalog(cases: readonly EvalCase[] = EVAL_CASES): void {
  assert(cases.length === EVAL_CATEGORIES.length * EVAL_CASES_PER_CATEGORY, "catalog size");
  const ids = new Set<string>();
  for (const item of cases) {
    assertCaseShape(item);
    assert(!ids.has(item.id), `duplicate eval case id: ${item.id}`);
    ids.add(item.id);
  }
  for (const category of EVAL_CATEGORIES) {
    const bucket = cases.filter((item) => item.category === category);
    assert(bucket.length === EVAL_CASES_PER_CATEGORY, `${category} must have ten cases`);
    for (const difficulty of EVAL_DIFFICULTIES) {
      const count = bucket.filter((item) => item.difficulty === difficulty).length;
      assert(count >= 2, `${category} needs at least two ${difficulty} cases`);
    }
    const holdout = bucket.filter((item) => item.split === "holdout").length;
    assert(holdout === 2, `${category} needs exactly two holdout cases`);
    const smoke = bucket.filter((item) => item.smoke).length;
    assert(smoke === 2, `${category} needs exactly two smoke cases`);
  }
}
