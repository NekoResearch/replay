# Replay evals

Replay evals are the product-quality benchmark for the verifier. They measure
whether Replay reaches the right verdict for the right reason across real
full-stack, backend, frontend, CLI, database, distributed and combined targets.

## Corpus

The corpus contains **70 base cases** across seven categories and ten cases per
category. Every case runs two variants:

- `clean`: expected verdict `passed`, every claim passes, no confirmed findings
- `bug`: one or more seeded defects, expected verdict `failed`, and every claim
  in `expectedBugFailing` fails while the remaining claims pass

That gives **140 standalone end-to-end runs** per mode. Each category has at least two
cases at every difficulty level: `easy`, `medium`, `hard` and `super-hard`.
Fourteen cases (two per category) are marked `holdout`; smoke cases are always
in the `dev` split.

| Category | Targets exercised |
| --- | --- |
| `backend` | HTTP status, JSON fields, validation, authz, pagination, sorting,
  idempotency, degraded contract |
| `frontend` | DOM text, navigation/back, click, form validation, reload persistence,
  Enter key, filtering, modal chain |
| `cli` | Help, stdout contract, exit codes, invalid args, filesystem output, env config, stderr separation, multi-command |
| `database` | Seed/schema/migrations, unique constraints, cascade delete, rollback, persistence, SQL injection, reopen, index plan, tenant isolation |
| `fullstack` | UI + API + SQLite together: add/delete/filter/login/reload persistence, snapshot reset, endpoint reset, combined flow |
| `distributed` | Docker Compose API + worker + Redis: async job, cache, heartbeat, dedupe, eventual consistency, retry/backoff, FIFO order, recovery |
| `combined` | Snapshot, endpoint reset, proxy faults, named fault plans, auth roles, mode parity, base-vs-head differential, auto directions |

Each case materializes a fresh repository with a target manifest and a stub
Docker/Compose definition. In default **discover** mode the deterministic
application is built into a hidden local Docker image and is not present in the
source repository; the verification profile contains no claims or expected
oracles. The agent receives only a natural-language requirement and must
explore the running application, choose its own steps and typed oracle, call
`propose_finding`, and let the referee replay from fresh state. The bug variant
changes runtime application behavior; clean and bug runs receive identical
requirements and empty profiles.

In optional `--mode verify` mode, the profile contains pre-authored claims and
the application source is materialized normally. That mode measures referee
and claim verification, while default discover mode measures Replay finding
defects on its own without answer assistance.

## What runs

`bun run evals` spawns a real Replay server in an isolated temporary data root
and runs every selected variant through the product surface:

1. `POST /api/targets` registers the materialized target repository.
2. In discover mode it builds the hidden runtime image from fixture files outside
   the repo, emits a Dockerfile that only extends that image, and removes all
   claims/oracles from `verify.json`.
3. `POST /api/sessions` starts fresh-target verification with requirement-based
   instruction, one discovery direction per requested arm (black-box, white-box or
   both), action/timeout budgets and options. Black-box sessions receive no source
   context or `read_file`; white-box sessions receive the repository, branch diff
   and scoped risk hypotheses when the fixture provides a feature-branch change.
4. Replay runs its real planner, fresh target build/boot, browser/shell agent
   loop, `propose_finding` submission, independent referee replay, evidence
   hashing and artifact writers.
5. The runner verifies verdict, arm separation, claim/no-assistance state, referee
   finding confirmation or clean non-confirmation, plan/scenario/report/coverage/
   states/directions artifacts, artifact manifest and cleanup (`instances=0`,
   `activeSessions=0`).
5. The runner removes the target, any remaining instances and the fixture.

For local development, fixtures can be kept with `--keep-work`.

## Commands

```sh
bun run evals:check
bun run evals:audit

# Three discovery-arm scenarios (versioned under data/evals/eval-NNNN/<arm>/)
bun run evals -- --mode discover --tier smoke --arms black-box
bun run evals -- --mode discover --tier smoke --arms white-box
bun run evals -- --mode discover --tier smoke --arms both

# Full corpus per arm: 70 cases x clean+bug = 140 e2e runs (both adds a session per case)
bun run evals -- --mode discover --tier full --arms black-box

# Focused runs
bun run evals -- --tier full --category backend,combined --difficulty super-hard
bun run evals -- --tier full --case combined-differential --variant both
bun run evals -- --split dev --category fullstack --keep-work
```

Options:

- `--tier smoke|full`
- `--mode discover|verify` (default `discover`; `discover` supplies no claims)
- `--variant both|clean|bug`
- `--category backend,frontend,cli,database,fullstack,distributed,combined`
- `--difficulty easy,medium,hard,super-hard`
- `--split all|dev|holdout`
- `--case <id>`
- `--arms black-box|white-box|both` (default `black-box`; `both` runs one session per arm)
- `--eval-number <n>` (default next `eval-NNNN` under gitignored `data/evals/`)
- `--report <path>` (overrides the versioned report path)
- `--keep-work`

The runner exits `0` only when every selected variant passes all checks.

## Self-QA benchmark

Replay's own runtime is also a target: `.replay/target.json` builds an inner
Replay with isolated data, no provider keys and no Chromium. Run the lifecycle
proof and the deterministic claims through an already-running outer server:

```sh
bun run replay -- verify --root . --json
bun run evals:self -- --mode claims --report workingdocs/selfqa-claims.json
bun run evals:self -- --mode discovery --report workingdocs/selfqa-discovery.json
```

`evals:self` uses `opencode/deepseek-v4.1-flash` by default. The claims layer
must pass all required claims with `coverageMet` and no findings. The discovery
layer explores a temporary inner Replay copy with an empty profile and reports
confirmed findings and artifacts. See [self/README.md](self/README.md).

## Report and scoring

Each run writes a JSON report with every check and a summary overall, by
category, by difficulty and by split:

- `cleanPassed/cleanTotal`: false-failure resistance
- `bugPassed/bugTotal`: seeded-defect detection accuracy
- `total`, `failed`, `passRate`
- `avgDurationMs`, `totalTokens`

The runner also checks hard safety conditions: required artifact references and
manifest files, exact claim outcomes, no unexpected referee findings/budget
exhaustion on clean runs, and zero leaked target instances or active sessions.

## Hillclimbing protocol

1. Record a baseline on the full or smoke tier with the current verifier.
2. Inspect failures by category, difficulty, claim outcome and check name.
3. Make one verifier-design change at a time; keep model, fixtures and eval
   version fixed.
4. Iterate on the `dev` split (`--split dev`). Do not tune against `holdout`.
5. Confirm accepted changes on the full corpus and use `holdout` results as the
   held-out comparison.
6. Compare clean pass rate and bug pass rate together: a design that fails
   fewer bugs but breaks clean targets is not an improvement.

The first baseline should be the current verifier before testing prompt/plan
injection, stateful claim grouping, oracle coverage tightening, direction
policy changes or reproduction policy changes. Keep one eval number per
scenario/slot and compare reports from `data/evals/eval-NNNN/<arm>/report.json`;
`data/` is gitignored, so copy a report into `workingdocs/` only when a
human-readable summary is needed.
