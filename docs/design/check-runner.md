# Deterministic check runner

## Problem

QA and CI need to run authored claims and saved regressions from a fresh target
without a model, a provider key or a web server. Sessions of kind `bootstrap`,
`commit` and `pr` need the same checks beside their exploration.

The domain has two required deterministic checks:

- a **claim** is an expected invariant; it passes when its oracle matches;
- a **regression** stores a previously confirmed defect; it passes when the
  defect does not appear in two attempts, fails when it appears in both, and is
  inconclusive otherwise.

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
fresh instance, prepares optional snapshot reset, replays every check and writes
`report.json`, evidence per check and the regression exports.

Exit codes: `0` passed, `1` failed or cleanup failure, `2` usage/input error,
`3` blocked, `4` inconclusive.

## Limits

| Resource | Limit | Unit |
| --- | --- | --- |
| Check timeout | 900,000 default, 1,000 to 3,600,000 | ms |
| Claims selected | 200 | claims |
| Checks per run | 400 | claims and regressions |
| Attempts per regression | 2 | attempts |
| One scenario | 180,000 | ms |
| Shell command | 30,000 | ms |
| Oracle polls | 4, 500 ms apart | polls |
| Default check artifact directories retained | 20 | directories |
| One check | 1 | target instance |

## Fault model

- Manifest, profile and regression files are untrusted input and fail with a
  typed input error before Docker starts.
- A reset, a step or an oracle that cannot run makes that check `blocked`. It is
  never counted as passed.
- When the check runs out of time, the current and the remaining checks are
  `inconclusive`.
- A `differential_json` check without `--base` is refused before Docker starts.
- A check instance left over from a crashed session is removed before reuse.
- Cleanup runs in `finally` for the instance, mode probe, base probe, fault
  proxy and browser drivers; cleanup failure is reported and exits non-zero.
- The runner never saves new regressions. Only a finished session does.

## Napkin math

A check with 15 claims and 2 regressions costs 19 fresh resets. At about 2 s
per reset plus 0.5 s for the browser, that is under a minute. Token cost is zero.

## Shared code

`src/verifier/scenario-runner.ts` replays one scenario and is the only code that
does. `src/verifier/verdict.ts` holds the rules that turn outcomes into a verdict.
A check with only regressions can pass. A check with nothing selected is an error.
