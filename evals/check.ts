import { assert, parseManifest } from "../src/manifest.ts";
import { parseVerificationProfile } from "../src/verifier/profile.ts";
import { EVAL_CASES, validateCatalog } from "./catalog.ts";
import { buildProfile, manifestRaw } from "./fixtures.ts";
import { REAL_CASES, validateRealCases } from "./real/cases.ts";

validateCatalog(EVAL_CASES);
assert(EVAL_CASES.length === 70, "eval catalog must contain seventy cases");
let checked = 0;
for (const item of EVAL_CASES) {
  parseManifest(manifestRaw(item));
  for (const variant of ["clean", "bug"] as const) {
    parseVerificationProfile(buildProfile(item, variant, "verify"));
    parseVerificationProfile(buildProfile(item, variant, "discover"));
    checked += 1;
  }
}
assert(checked === 140, "every eval case needs clean and bug profiles");
validateRealCases(REAL_CASES);
process.stdout.write(
  `eval catalog valid: ${EVAL_CASES.length} synthetic cases, ` +
    `${checked} profiles, ${REAL_CASES.length} real cases\n`,
);
