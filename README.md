<div align="center">

# Replay

**End-to-end verification for software written by agents.**

[![CI](https://github.com/NekoResearch/replay/actions/workflows/ci.yml/badge.svg)](https://github.com/NekoResearch/replay/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Bun](https://img.shields.io/badge/Bun-%3E%3D1.1-black?logo=bun)](https://bun.sh)

</div>

Replay boots an application in a disposable, hermetic deployment, drives it in a real browser and an optional target shell with an agent, and records reproducible evidence. Every run becomes a session with derived verdicts, typed claims, regression scenarios, screenshots, logs and optional video.

## How it works

Replay has two layers:

- **Target runtime** — `replay` builds, boots, resets, observes and destroys a *target*: an application behind one loopback URL, defined by `.replay/target.json` and files under `.replay/target/`.
- **Verification web app** — stores named targets, runs verifier sessions with browser and shell drivers, and records each run as a session. For `bootstrap`, `commit` and `pr` runs it uses the target runtime to build once per revision and allocate a fresh isolated target instance per direction.

```text
  .replay/target.json
          │
          ▼
  ┌──────────────────┐   fresh target per    ┌──────────────────────────┐
  │  Target runtime  │ ────────────────────▶ │  Verifier session        │
  │  build/up/reset  │ ◀──────────────────── │  browser + shell drivers │
  └──────────────────┘   build, bind, clean   │  explorer → referee      │
                                              │  evidence + scenarios    │
                                              └──────────────────────────┘
```

A target can also define an optional `.replay/target/verify.json` with allowed shell services and deterministic claims. The acting agent proposes findings with typed oracles; a referee replays each candidate from fresh target state and derives `passed`, `failed`, `blocked` or `inconclusive`.

A target can be a single Dockerfile container or a full Docker Compose stack with a database, API, frontend, cache, worker or stubs. Modes switch services and environment variables over the same stack, so one target can run a `full` stack and a `mock` backend.

## Quick start

### Requirements

- Bun 1.1 or newer
- Docker Engine with Compose v2 (for target commands)
- Git
- Chromium (for browser runs; `replay run` offers to install it)
- macOS or Linux

### Install

The package is `@nekoresearch/replay`. It includes the `replay` CLI, the local web app and the `replay-target` agent skill.

```sh
bun add -g @nekoresearch/replay
# or
npm install -g @nekoresearch/replay

replay skill install
replay web
```

Open <http://127.0.0.1:4174>.

`replay skill install` copies the bundled `replay-target` skill into the standard skill directories for OpenCode, Claude Code, Cursor, Codex and the generic `~/.agents/skills` location. Narrow the install with `--agent opencode,claude` or redirect it with `--dir <skills-dir>`. `replay skill path` prints the bundled skill path.

### Run from source

```sh
bun install
bun run build:web
bun run web
```

`bin/replay` runs the CLI directly from the checkout. In a source checkout, the first web server start seeds a **Self host** target pointing at the local app when `data/web-targets.json` does not exist yet, so Replay can verify itself without setting up a target by hand.

To test the packaged build from a local tarball:

```sh
bun run build
bun pm pack --destination /tmp/replay-pack
bun add -g /tmp/replay-pack/nekoresearch-replay-0.1.0.tgz
```

## Targets

A target lives in `.replay/target.json` with its authored files under `.replay/target/`. It declares the build source, entry port, health check, runtime limits, optional modes, a service inventory and any known gaps. Compose targets can define modes that toggle profiles and environment variables.

```sh
replay build     --root .
replay up        --root . --name a --mode full
replay status    --root .
replay logs      --root . --name a --tail 50 --service api
replay telemetry --root . --name a --json
replay reset     --root . --name a
replay down      --root . --name a
replay down      --root . --all
replay verify    --root . --mode full
replay check     --root . --json
```

`replay verify` runs the full proof loop: build, boot, health probe, reset, health probe, destroy. It reports timings for each step and whether everything was cleaned up.

`replay check` runs `.replay/target/verify.json` claims and the stored regression pack through the same referee and evidence pipeline without a model or web server. It boots one fresh target, evaluates every selected claim and regression from fresh state, writes `plan.json`, `scenario.json`, `report.json`, `coverage.json`, `states.json` and exports under `.replay/.state/verify/checks/<id>/`, then destroys the target. Exit codes are `0` passed, `1` failed or cleanup failure, `2` usage error, `3` blocked and `4` inconclusive. Use `--claim` and `--regression` with comma-separated ids to rerun a subset.

Source checkouts store sessions and traces under `<repo>/data`. Installed packages use `~/.replay/data`. Environment variables override both; see the [technical reference](docs/technical-reference.md#web-server-configuration).

## Web app

Start the app with `replay web` from an installed package, or `bun run web` from a source checkout. It listens on `http://127.0.0.1:4174` by default.

1. Open **Settings** and add an API key for OpenAI, Anthropic, Google, OpenCode, OpenRouter or Z.AI. Keys are saved to `web-settings.json` in the data root with mode `0600` and are never returned by the API. Environment variables such as `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `OPENCODE_API_KEY`, `OPENROUTER_API_KEY` and `ZAI_API_KEY` also work as fallbacks.
2. Add a running target URL on **Targets**, or store a target with an absolute `repoRoot` for fresh verification. For fresh targets, add optional `.replay/target/verify.json` with allowed shell services, reset strategy and deterministic claims.
3. Start a run on **Agent**. Choose shared exploration, bootstrap, commit or PR verification; set revision/base/mode, browser engine, shell driver, fault plan, discovery arms and automatic or explicit directions (1–12). Black-box arms receive no repository, diff or `read_file`; white-box arms receive the attached repository, diff and bounded `read_file`. For discovery on a branch with changed files, a risk planner proposes bounded typed directions from the diff before the explorer sessions start. The verifier planner chooses the final direction count from host capacity, partitions selected claims/regressions or arm directions across sessions, and queues directions above active-session capacity. The same form accepts a target root so the backend agent gets the same branch/diff/source context as CLI runs. Fresh verification builds the checked-out revision and gives every direction its own isolated target instance.
4. Inspect the session: derived verdict, driver descriptors, fresh target binding, referee claim coverage and reproduction results, confirmed and quarantined findings with evidence links, shell steps, screenshots, page snapshots, console and network logs, optional video, Playwright trace, `scenario.json`, `plan.json`, `report.json`, `coverage.json` and Playwright/pytest regression exports. Running sessions can be paused and resumed from the session page or CLI. Sessions live under the data root.

Browser runs need Chromium. When it is missing, `replay run` checks server health first. On an interactive local terminal it offers to install Chromium for the server's Playwright version. Non-interactive runs and remote servers exit with the exact install command.

## Drive Replay from a coding agent

The HTTP API is the complete orchestration surface. Any coding agent or client can connect to `REPLAY_WEB_URL`, manage targets, read or write profiles and regressions, preview plans, start and control sessions, stream events, download artifacts and drive target runtime lifecycle operations. The Web UI and `replay` session commands are clients over that API. Set `REPLAY_API_TOKEN` on the server to require `Authorization: Bearer <token>` on every `/api/*` route.

The session commands call the same HTTP API on `REPLAY_WEB_URL`:

```sh
replay run --url http://127.0.0.1:55861 \
  --instruction "Verify the invariants for the feature branch." \
  --directions 3 --arms both --wait --json

replay run --target-root /path/to/repo --kind commit \
  --instruction "Verify this commit." --directions 2 --arms white-box --wait --json

replay list --json
replay show <session-id> --json
replay pause <session-id>
replay resume <session-id>
replay stop <session-id>
replay health
```

Use `--fast` to skip video and trace encoding. Use `--target-root DIR --target-instance NAME` to attach target telemetry to a shared-URL session. Fresh verification flags include `--kind bootstrap|commit|pr|explore`, `--revision REF`, `--base REF`, `--mode ID`, `--browser-engine chromium|firefox|webkit`, `--shell|--no-shell` and `--arms black-box|white-box|both`. Default arms are black-box for bootstrap/explore, white-box for commit and both for pr; an explicit white-box arm requires an attached repository. `REPLAY_WEB_URL` overrides the server URL (default `http://127.0.0.1:4174`).

Preview the planner and write a profile directly over HTTP when building a custom client:

```sh
curl -sS http://127.0.0.1:4174/api/targets/$TARGET_ID/profile
curl -sS -X POST http://127.0.0.1:4174/api/plans \
  -H 'content-type: application/json' \
  -d '{"targetId":"'$TARGET_ID'","verification":{"kind":"commit","freshTargets":true},"directions":"auto"}'
```

The [technical reference](docs/technical-reference.md#http-api) lists every target, profile, plan, session, artifact and runtime endpoint.

## Evals and hillclimbing

The repository includes a 70-case verifier benchmark under `evals/` spanning backend, frontend, CLI, database, full-stack, distributed and combined targets. Every case has a clean and seeded-bug variant, runs through the real Replay server/session/planner/referee/artifact pipeline, and carries an `easy` to `super-hard` difficulty label. Default discovery mode supplies only a requirement with no verification claims or source hints, so Replay must find and confirm defects itself.

```sh
bun run evals:check
bun run evals:audit
bun run evals -- --mode discover --tier smoke --arms black-box
bun run evals -- --mode discover --tier smoke --arms white-box
bun run evals -- --mode discover --tier smoke --arms both
```

```sh
bun run evals:real -- --arms black-box
bun run evals:real -- --arms white-box
bun run evals:real -- --arms both
bun run evals:real:persist -- --prefix candidate --arms both
bun run evals:real:compare -- --baseline A.json --candidate B.json --markdown compare.md
```

Eval reports are versioned under gitignored `data/evals/eval-NNNN/<arm>/report.json` with a matching `report.md`; pass `--eval-number N` to pin a slot. `evals:real:persist` removes its UI target after each run by default so repeated evals do not accumulate targets; pass `--keep-targets` only when inspecting a run. See [evals/README.md](evals/README.md) for the synthetic corpus, scoring, report format and hillclimbing protocol, and [evals/REAL.md](evals/REAL.md) for the real-codebase discovery benchmark.

## Self-QA with Replay

Replay is also its own Docker target: `.replay/target.json` builds the server
from the current working tree with isolated data, no provider keys and no
Chromium, so an outer Replay instance can verify a disposable inner Replay
without recursive agent runs.

```sh
bun run replay -- verify --root . --json
bun run replay -- check --root . --json
bun run evals:self -- --mode claims --report workingdocs/selfqa-claims.json
bun run evals:self -- --mode discovery --report workingdocs/selfqa-discovery.json
```

`replay check --root .` runs the 15 deterministic health, API-validation,
settings-redaction and UI-route claims in `.replay/target/verify.json` directly
with no outer server or model call. `bun run evals:self -- --mode claims` runs
the same claims through an outer Replay session and agent loop. The `discovery`
layer lets an outer agent explore a temporary copy of the inner Replay with an
empty profile and confirms findings from fresh state. See
[evals/self/README.md](evals/self/README.md).

## Documentation

| Document | What it covers |
| --- | --- |
| [Architecture](docs/architecture.md) | How the target runtime, drivers, referee and web app fit together, and the trade-offs behind their design. |
| [Technical reference](docs/technical-reference.md) | Manifest schema, verification profile, CLI commands, HTTP API, providers, storage and limits. |
| [Evals](evals/README.md) | Verifier benchmark corpus, difficulty and splits, full-product e2e runner and hillclimbing protocol. |
| [Deterministic check runner](docs/design/check-runner.md) | Model-free claims and regressions through the shared referee, artifacts and exit codes. |
| [Verifier v2 design](docs/design/verifier-v2.md) | Diagnosis, proposed verifier architecture, limits, fault model and phased plan. |
| [Target skill](skills/replay-target/SKILL.md) | How an agent analyzes a repository and authors a target. |
| [Development](DEVELOPMENT.md) | Local setup, skill installation and checks. |

## Development

```sh
bun install
bun run build:web
bun run web
bun test
bun run typecheck
```

## License

MIT. See [LICENSE](LICENSE).
