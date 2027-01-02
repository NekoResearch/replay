import { assert } from "../manifest.ts";
import type { BrowserDriver } from "../server/browser.ts";
import { emptyDetectors, evaluateOracle, type OracleSpec } from "../verifier/oracle.ts";

const LOOKS_MAX = 4;
const LOOK_WAIT_MS = 500;

export async function pageCheckProblem(
  browser: Pick<BrowserDriver, "execute">,
  oracle: OracleSpec,
  firstSeq: number,
  waitMs = LOOK_WAIT_MS,
): Promise<string | null> {
  assert(firstSeq >= 1, "a look at the page needs a step number");
  assert(waitMs >= 1 && waitMs <= LOOK_WAIT_MS, "the wait between looks must stay bounded");
  let problem = "the page was not read";
  for (let look = 0; look < LOOKS_MAX; look += 1) {
    const action = look === 0 ? "snapshot" : "wait";
    const seen = await browser.execute(action, look === 0 ? {} : { ms: waitMs }, firstSeq + look);
    const { passed, reason } = await evaluateOracle(oracle, {
      snapshot: seen.snapshot, detectors: emptyDetectors(),
    });
    if (passed) return null;
    problem = reason;
  }
  assert(problem.length > 0, "a check that does not hold has a reason");
  return problem;
}
