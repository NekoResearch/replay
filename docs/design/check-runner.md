# Deterministic check runner

## Problem

Claims and regression scenarios already have a single source of truth, typed
chains and the referee pipeline. They can only be evaluated inside an agent
session today, which requires a model provider key, agent steps and a chat
instruction. QA and CI need to execute the same deterministic checks from a
fresh target instance without any LLM involvement, while still producing the
same evidence artifacts and referee verdict.

The domain has two required deterministic checks:

- a **claim** is an expected invariant; it passes when its oracle matches;
- a **regression** stores a previously confirmed defect; it passes when the
  defect is no longer reproduced, fails when it is reproduced, and is
  quarantined when replay itself cannot complete.

## Interface

`src/verifier/check.ts` exposes `runCheck(options)` and `checkExitCode(result)`.
The CLI command `replay check` is a thin adapter over this core.

```
replay check --root <dir>
  [--mode <id>] [--base <ref>]
  [--claim <id,id>] [--regression <id,id>]
  [--artifacts <dir>] [--timeout-ms <n>]
  [--browser-engine chromium|firefox|webkit]
  [--shell-driver target-exec|remote-http]
  [--fault-plan <name>] [--json]
```

The runner reads `.replay/target.json`, `.replay/target/verify.json` and
`.replay/.state/verify/regressions.json`, builds the target once, starts one
fresh instance, prepares optional snapshot reset, runs the existing referee and
writes the same artifact set used by sessions.

Exit codes: `0` passed, `1` failed or cleanup failure, `2` usage/input error,
`3` blocked, `4` inconclusive, `5` unknown.

## Limits

| Resource | Limit | Unit |
| --- | --- | --- |
| Check timeout | 900,000 default, 1,000 to 3,600,000 | ms |
| Claims selected | 200 | claims |
| Regressions selected | 42 (30 candidate slots + 12 regression slots) | scenarios |
| Reproduction attempts | 2 | attempts |
| Shrink attempts | 6 | attempts |
| Scenario steps | 80 | steps |
| Shell calls | 30 | calls |
| Shell time | 120,000 | ms |
| Artifact files per check | bounded by referee writer | files |
| Default check artifact directories retained | 20 | directories |
| One check | 1 | target instance |

## Fault model

- Manifest, profile and regression files are untrusted input and fail with a
  typed input error before Docker starts.
- Build, boot, reset, oracle evaluation and evidence hashing can fail; the
  referee quarantines replay failures and blocks claims whose oracles could
  not be evaluated.
- A missing base ref makes a `differential_json` oracle blocked, never passed.
- Cleanup runs in `finally` for the instance, mode probe, base probe, fault
  proxy and browser drivers; cleanup failure is reported and exits non-zero.
- The runner never persists new regressions. Confirmed regressions stay in the
  existing store; promotion is still an explicit session/discovery action.

## Napkin math

A check with 15 claims and 2 regressions costs 17 fresh resets. At about 2 s
per reset plus 0.5 s browser launch, execution is about 45 s locally, compared
with 128 s for the agent-backed self-QA claim session. Token cost is zero.
Artifacts are the same scale as a small session: screenshots per claim,
`report.json`, `coverage.json`, `scenario.json`, `plan.json` and `states.json`.

## Shared pipeline

The runner does not reimplement claim or regression evaluation. It calls
`runReferee` with an empty agent scenario and no candidates. Claims are
evaluated by `evaluateAllClaims`; stored regressions are evaluated by the
referee's candidate evaluator as required regression checks. Verdict
derivation in `deriveVerdict` counts required claims and passed regressions
together, so a regressions-only check can pass without fabricating a claim.
