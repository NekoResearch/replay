<div align="center">

# Replay

**End-to-end verification for software written by agents.**

[![CI](https://github.com/NekoResearch/replay/actions/workflows/ci.yml/badge.svg)](https://github.com/NekoResearch/replay/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Bun](https://img.shields.io/badge/Bun-%3E%3D1.5-black?logo=bun)](https://bun.sh)

</div>

Replay runs your application, tests it with a team of agents in real browsers, and reports the defects that a second agent could reproduce. It keeps the steps, screenshots and recordings for each one.

## How it works

```text
survey ──▶ charters ──▶ investigators (in parallel) ──▶ suspected defects ──▶ reproducers ──▶ report
              ▲                                                                    │
              └───────────────── plan more when the queue runs dry ◀──────────────┘
```

1. A **surveyor** signs in, walks the app and writes test charters. A charter is one area, one question and a few concrete scenarios for this app.
2. **Investigators** each take a charter in their own browser and file anything that looks wrong.
3. A **reproducer** gets the claim but not the reasoning, starts from a clean browser and tries to make it happen again.
4. The **report** lists confirmed, unverified and dismissed findings, each with the reason.

Two layers support this:

- **Target runtime.** `replay` builds, boots, resets and destroys a *target*: your app behind one local URL, defined by `.replay/target.json`.
- **Deterministic checks.** `replay check` runs the claims in `.replay/target/verify.json` and the saved regressions without a model. Confirmed findings with a typed check become regressions.

A black-box run sees only the running app. A white-box run also reads the diff and the source, and still has to show each defect in the app. The design is in [docs/design/charter-loop.md](docs/design/charter-loop.md).

A target can be a single Dockerfile container or a full Docker Compose stack with a database, API, frontend, cache, worker or stubs. Modes switch services and environment variables over the same stack, so one target can run a `full` stack and a `mock` backend.

## Quick start

### Requirements

- Bun 1.5 or newer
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
bun add -g /tmp/replay-pack/nekoresearch-replay-0.2.0.tgz
```

## Targets

A target lives in `.replay/target.json` with its authored files under `.replay/target/`. It declares the build source, entry port (left out for a command line tool), health check, runtime limits, optional modes, a service inventory and any known gaps. Compose targets can define modes that toggle profiles and environment variables.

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

`replay check` runs the claims in `.replay/target/verify.json` and the saved regressions without a model or web server. It boots one fresh target, runs every check from fresh state, writes `report.json`, evidence and exports under `.replay/.state/verify/checks/<id>/`, then destroys the target. Exit codes are `0` passed, `1` failed or cleanup failure, `2` usage error, `3` blocked and `4` inconclusive. Use `--claim` and `--regression` with comma-separated ids to rerun a subset, and `--attach <name>` to check an instance that is already running.

Source checkouts store sessions and traces under `<repo>/data`. Installed packages use `~/.replay/data`. Environment variables override both; see the [technical reference](docs/technical-reference.md#web-server-configuration).

## Web app

Start the app with `replay web` from an installed package, or `bun run web` from a source checkout. It listens on `http://127.0.0.1:4174` by default.

1. Open **Settings** and add an API key for OpenAI, Anthropic, Google, OpenCode, OpenRouter, Vercel AI Gateway or Z.AI. Keys are saved to `web-settings.json` in the data root with mode `0600` and are never returned by the API. Environment variables such as `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `OPENCODE_API_KEY`, `OPENROUTER_API_KEY`, `AI_GATEWAY_API_KEY` and `ZAI_API_KEY` also work as fallbacks.
2. Add a running target URL on **Targets**, or store a target with an absolute `repoRoot` for fresh verification. For fresh targets, add optional `.replay/target/verify.json` with allowed shell services, reset strategy and deterministic claims.
3. Start a run on **Agent**. Pick the target and model, say what to test, and set the time limit and how many testers work at once. Choose black-box, white-box or both, and whether to test the given URL or a fresh build of the branch.
4. Watch the session. It shows findings first, then checks, charters, live screens, steps, timing, logs and recordings. A run can be paused, resumed or stopped.

Browser runs need Chromium. When it is missing, `replay run` checks server health first. On an interactive local terminal it offers to install Chromium for the server's Playwright version. Non-interactive runs and remote servers exit with the exact install command.

## Drive Replay from a coding agent

The HTTP API is the complete orchestration surface. Any coding agent or client can connect to `REPLAY_WEB_URL`, manage targets, read or write profiles and regressions, start and control sessions, stream events, download artifacts and drive target runtime lifecycle operations. The Web UI and `replay` session commands are clients over that API. Set `REPLAY_API_TOKEN` on the server to require `Authorization: Bearer <token>` on every `/api/*` route.

The session commands call the same HTTP API on `REPLAY_WEB_URL`:

```sh
replay run --url http://127.0.0.1:55861 \
  --instruction "Test creating, editing and searching bookmarks." \
  --time-budget-ms 1200000 --parallel 4 --wait --json

replay run --target-root /path/to/repo --kind commit \
  --instruction "Test what this commit changes." --arms white-box --wait --json

replay list --json
replay show <session-id> --json
replay pause <session-id>
replay resume <session-id>
replay stop <session-id>
replay health
```

Use `--fast` to skip video and trace encoding. Use `--target-root DIR --target-instance NAME` to attach target telemetry to a shared-URL session. Fresh verification flags include `--kind bootstrap|commit|pr|explore`, `--revision REF`, `--base REF`, `--mode ID`, `--browser-engine chromium|firefox|webkit`, `--shell|--no-shell` and `--arms black-box|white-box|both`. Default arms are black-box for bootstrap/explore, white-box for commit and both for pr; an explicit white-box arm requires an attached repository. `REPLAY_WEB_URL` overrides the server URL (default `http://127.0.0.1:4174`).

The [technical reference](docs/technical-reference.md#http-api) lists every target, profile, session, artifact and runtime endpoint.

## Evals and hillclimbing

The repository includes a 70-case verifier benchmark under `evals/` spanning backend, frontend, CLI, database, full-stack, distributed and combined targets. Every case has a clean and seeded-bug variant, runs through the real Replay server and session pipeline, and carries an `easy` to `super-hard` difficulty label. Default discovery mode supplies only a requirement with no verification claims or source hints, so Replay must find and confirm defects itself.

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
| [Documentation index](docs/README.md) | Every document and when to read it. |
| [Architecture](docs/architecture.md) | How the target runtime, exploration engine, check lane and web app fit together. |
| [Technical reference](docs/technical-reference.md) | Manifest schema, verification profile, CLI commands, HTTP API, providers, storage and limits. |
| [Evals](evals/README.md) | Verifier benchmark corpus, difficulty and splits, full-product e2e runner and hillclimbing protocol. |
| [Deterministic check runner](docs/design/check-runner.md) | Model-free claims and regressions, artifacts and exit codes. |
| [Charter loop](docs/design/charter-loop.md) | Design of the exploration engine, its evidence, limits and fault model. |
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
