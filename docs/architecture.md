# Replay architecture

Replay verifies an application by running it in a disposable environment and driving it with an agent. The repository contains two layers:

- `replay` builds, starts, resets and destroys a **target**: a full-stack deployment of the application behind one loopback URL.
- The Replay web app registers targets, runs an agent against one in a real browser, and records the run as a session with findings and evidence.

The web app can run in two target modes. Ad-hoc exploration accepts a running URL and uses no target lifecycle. Fresh verification (`bootstrap`, `commit` or `pr`) calls the target runtime in process to build the requested revision once and allocate a disposable target instance per session. Target state still lives under the target root; the web app does not share session state with the target process.

## Overview

```mermaid
flowchart TB
  user["Developer or coding agent"] --> clients["Web UI or replay CLI"]
  clients --> api["HTTP API<br/>src/server/server.ts"]
  api --> manager["Session manager: queue and lifecycle<br/>src/server/manager.ts"]
  manager --> run["Session run<br/>src/server/session-run.ts"]
  run --> mission["Charter loop, uses a model<br/>src/qa/"]
  run --> checks["Check lane, no model<br/>src/verifier/"]
  ci["CI: replay check"] --> checks
  mission --> provider["Model provider<br/>src/server/providers.ts"]
  mission --> browser["Browser driver<br/>src/server/browser.ts"]
  checks --> browser
  run --> targets["Target runtime, Docker<br/>src/target.ts"]
  checks --> targets
  browser --> app["Application under test"]
  targets --> app
```

Three ideas explain most of the code:

- **Exploring and judging are separate.** One agent suspects a defect and a different agent, starting clean, has to make it happen again.
- **The model proposes, the code decides.** Verdicts, limits, scheduling and what may be saved are plain code.
- **Everything is bounded.** Time, turns, tokens, output sizes, retries and instances all have fixed limits.

### Where the code lives

| Area | Files | Responsibility |
| --- | --- | --- |
| Target runtime | `src/target.ts`, `src/manifest.ts`, `src/state.ts`, `src/lock.ts`, `src/proc.ts` | Build, start, reset and remove Docker targets. `manifest.ts` is the only parser of `target.json`. |
| Telemetry | `src/telemetry.ts` | Lifecycle events and bounded reads of service events. |
| Exploration | `src/qa/` | Notebook, worker pool, agent roles, tools, secret masking, usage and report. |
| Browser | `src/server/browser*.ts`, `src/server/chromium.ts` | Playwright driver, actions, signals, network egress and the shared browser pool. How it decides that a page has settled is in [design/charter-loop.md](design/charter-loop.md#when-a-page-has-settled). |
| Checks | `src/verifier/` | Verification profile, typed oracles, scenario replay, fault proxy, probes, regressions and exports. |
| Sessions | `src/server/session-request.ts`, `manager.ts`, `session-run.ts`, `store.ts` | Parse a request, queue it, run it and persist it. |
| Models and settings | `src/server/providers.ts`, `settings.ts` | Provider registry, live catalog, keys and model construction. |
| Source context | `src/server/source.ts` | Branch, diff, search and reads for white-box runs. |
| Clients | `web/`, `src/replay-cli.ts`, `src/cli.ts`, `src/web-cli.ts`, `src/local-cli.ts` | Web UI and the `replay` command. |

## The target runtime

A target is defined by `.replay/target.json` and the files under `.replay/target/`. It can build from a Dockerfile or from a Docker Compose file. Dockerfile targets fit single containers. Compose targets fit applications with a database, backend, cache, queue, worker, proxy or stub services.

A target manifest declares:

- the build source and entry port;
- the health path and expected status code;
- global environment variables and runtime limits;
- one or more modes with Compose profiles and environment overrides;
- a service inventory with each service's role and kind;
- gaps that describe behavior the target does not reproduce;
- paths for the local telemetry contract.

Modes are switches over the same application. A typical manifest has a `full` mode that runs the real backend and a `mock` mode that keeps the frontend and proxy alive against a local stub. Only Compose targets can use profiles. A target with a single mode can omit the `modes` field and receive one default mode.

`services` is descriptive. It records whether a service is real, an emulator, a mock or a stub, and what role it plays. `gaps` is the human-readable list of missing behavior. The runtime does not interpret either field, but the UI and agents can use them to explain what a run actually proves.

### Lifecycle

`replay` drives Docker through a small set of idempotent operations:

- `build` builds a Dockerfile image or validates a Compose file. Dockerfile images are tagged with the target id, a root path hash and the Git short revision.
- `up` converges an instance to the requested mode and revision. It starts the container or Compose project, maps a free loopback port to the target entry port, and polls the health path until it receives the expected status. A target without an entry port is a terminal application: it gets no port, and is ready when a command runs in it.
- `status` checks live Docker state and health. It does not trust the recorded state file alone.
- `reset` destroys the instance and recreates it on the same port and mode from the built image.
- `down` removes the container or Compose project, its volumes and its state record. `down --all` also removes orphan containers that carry the Replay labels.
- `verify` runs build, boot, health probe, reset, health probe, and destroy. The result reports `buildMs`, `readyMs`, `resetMs`, `downMs`, the two probe results and `cleanedUp`.

The runtime keeps state under `<root>/.replay/.state/target/`. Each instance has a JSON record, a lock directory and a telemetry directory. Builds lock by target and root so two rebuilds do not race. Operations on one instance lock by instance name so two `up`, `reset` or `down` commands do not interleave.

Resource limits come from the manifest. Container targets enforce CPU, memory, pid and stop-timeout limits on the Docker container. Compose targets declare their own limits in the Compose file; the runtime enforces build, readiness, stop and command timeouts.

### Observability

Every target service receives `REPLAY_TARGET_ID`, `REPLAY_INSTANCE`, `REPLAY_MODE`, `REPLAY_SERVICE` and `REPLAY_TELEMETRY_DIR`. The runtime bind-mounts one host directory per instance at the service path. Three JSON Lines files share that directory:

- `runtime.jsonl` records lifecycle events written by `replay`.
- `events.jsonl` records service events such as state transitions, logs, spans and metrics.
- `proxy-access.log` records request outcomes from the entry proxy.

`replay telemetry` merges the three files, filters by service, kind and time, sorts by timestamp, and returns the last requested events. Reads are bounded to the tail of each file, so a large log cannot exhaust the CLI. Malformed lines increment a counter instead of failing the read. Starting or resetting an instance clears its telemetry. `down` keeps it for post-mortem inspection.

The telemetry directory is local development evidence, not a hardened audit log. It is created with group and world write permission so containers running as arbitrary users can append events. The runtime does not redact or authenticate it. Do not write secrets there.

## The verification web app

The web app is a Bun HTTP server in `src/server/` with a Vite React frontend in `web/`. It listens on `127.0.0.1:4174` by default.

The HTTP API is the complete orchestration surface. The Web UI and the `replay` session commands are thin clients over it. Setting `REPLAY_API_TOKEN` requires `Authorization: Bearer <token>` on every `/api/*` route; the token is compared by hash with a timing-safe check and never exposed.

The server owns four stores:

- **Targets**: named URLs in `data/web-targets.json`. A target record is a name, URL and optional description. It points to a running deployment. It does not start Docker containers by itself.
- **Settings**: provider API keys and the selected default model in `data/web-settings.json`. Files are written with mode `0600`. The HTTP API never returns raw keys; it returns key source and configuration state.
- **Sessions**: run records under `data/web-sessions/<session-id>/`, including metadata, events, the notebook, screenshots and optional video, trace and target telemetry.
- **Model cache**: the latest provider model lists and pricing in `data/web-models-cache.json`.

### Model catalog and providers

`src/server/providers.ts` defines the supported providers: OpenAI, Anthropic, Google, OpenCode, OpenRouter, Vercel AI Gateway and Z.AI. Each provider has a default model and a short static fallback list. When a provider key exists, the server fetches the live model list, with a bounded response size and timeout, and caches the result for five minutes. A provider key can come from the settings file or from an environment variable. Settings take precedence. Saving or removing a key drops the cached catalog. If the next load fails, the key change still succeeds and the response carries the load error.

Models use the string form `provider/model`, with an optional `#variant` suffix. The catalog resolves the selected model to a provider and constructs a Vercel AI SDK `LanguageModel` in the same process. Web runs do not require OpenCode or another external agent runtime. The HTTP API and the `replay` CLI are the integration surface for external coding agents.

### A session run

The limits and defaults for time and parallel testers live in `src/session-limits.ts`, which the web form, the CLI and the server share.

A session runs the charter loop. The design, its evidence and its limits are in [design/charter-loop.md](design/charter-loop.md).

```mermaid
flowchart LR
  request["Request"] --> target["Start the target"]
  target --> survey["Survey the app"]
  survey --> queue["Charter queue"]
  queue --> investigate["Investigate<br/>parallel jobs"]
  investigate -- suspicion --> reproduce["Reproduce<br/>own context"]
  reproduce --> book["Notebook"]
  book -- queue is short --> replan["Replan"]
  replan --> queue
  book -- time is up or no work left --> report["Report"]
  target -. "bootstrap, commit, pr" .-> checks["Checks<br/>own instance"]
  checks -.-> report
```

1. **Request.** `src/server/session-request.ts` validates the request. `src/server/manager.ts` creates one session per arm (black-box, white-box or both), queues it when the server is full, and starts it.
2. **Target.** Fresh runs (`bootstrap`, `commit`, `pr`) build the checked-out revision once and give each session its own instance, port and volumes. The instance is bound to the session by revision, image and mode, and is released when the session ends. `explore` runs use the given URL.
3. **Survey.** One agent signs in, walks the app and writes charters. Investigators start on the first charters while the survey continues.
4. **Investigate and reproduce.** A pool of workers shares one queue. Each job has its own browser context. Reproductions run before new charters. A reproducer sees the claim, not the reasoning behind it. It starts with the login from the survey, unless the claim says it must start signed out. It must test in the application whether the behaviour is by design before it confirms or dismisses it. The tools follow from what the target offers: a browser for pages, requests for an API, a terminal for an application without an address.
5. **Replan.** When the queue is short, a planner reads the notebook and adds charters or ends the run.
6. **Checks.** For `bootstrap`, `commit` and `pr`, the first session also runs `runCheck` beside the exploration, on its own instance. It evaluates the claims in `verify.json` and the saved regressions without a model.
7. **Report.** One model call groups duplicates. The session record lists confirmed, unverified and dismissed findings, each with the reason. Findings with a typed check that held at the end of the reproduction are saved as regressions. The check must read what the reproducer saw last: the page, or the output of its last command.

Every suspicion ends in one of three lists:

| Reproducer's answer | Meaning | Listed as |
| --- | --- | --- |
| `confirmed` | It happened again in a new browser context, and no test showed it is by design. | Confirmed |
| `not_reproduced` | The steps were followed and the behaviour did not appear. | Dismissed |
| `not_a_bug` | The application shows the behaviour is by design, in at least three words that the reproducer quoted from a page or command output it saw, that it did not type itself and that are not in the claim. | Dismissed |
| `blocked`, or no answer before the deadline | It could not be tested, or the reproducer answered `unclear`: it saw the behaviour and tested it, but could not tell whether it is wrong. The reason says which. | Unverified |

The notebook is the only shared state. It changes through pure functions in `src/qa/notebook.ts` and is saved after every change, so a server restart continues the session. The model never decides the verdict: `failed` means a confirmed defect or a failed check, `passed` needs passing checks, `blocked` means the target could not be tested, and everything else is `inconclusive`.

### Black-box and white-box

Both arms run the same loop as separate sessions with separate notebooks. The white-box session also receives the branch, the diff against the merge base, `search_source` and `read_source`. The black-box record and prompts never contain source. Code is a source of ideas; every report still needs behaviour seen in the running app.

### Deterministic checks

`replay check` runs the claims in `.replay/target/verify.json` and the saved regressions from a fresh target, without a model. Claims cover page text, URLs, detectors, HTTP status and JSON, shell output, persistence after reload, mode parity and base-versus-head differences. `src/verifier/scenario-runner.ts` replays the steps and `src/verifier/verdict.ts` derives the verdict. See [design/check-runner.md](design/check-runner.md).

### Browser isolation and evidence

The server owns one Playwright browser process per engine. Every job gets its own context. Investigators start from the survey's cookies and storage. Reproducers start from them too when the survey signed in and the claim does not need to start signed out. That carries over drafts and filters kept in browser storage. They use their own data. Jobs in one session share the application's data, so charters name what they modify.

Top-level navigation stays on the target origin, and redirects away from it are undone. Requests to other public origins are allowed because real apps need them. Connections to private, local or unresolvable hosts are blocked by a proxy inside the driver, except the target itself. Text typed into password fields is hidden in events, the notebook view and the report, and a run that typed one is never saved as a regression. The [design](design/charter-loop.md) lists the known gaps.

A new tab becomes the current tab. A tab that never loads a page, as a download link opens, is closed and reported, and the agent stays on the page it was on.

Console errors, page errors and failed requests are shown to the agent on the action that caused them. They are hints, not findings. Shell commands run only inside an allow-listed target service, never on the host.

Full recording keeps a video and a Playwright trace for every job. Fast recording keeps screenshots, steps and logs.

## Current boundaries

Replay is local-first and single-user. The settings file stores provider keys in plaintext with mode `0600`. Bind the server to a trusted interface only.

- Fresh runs test the checked-out revision. A different revision is rejected instead of creating a worktree.
- Jobs in one session share one application instance. A charter that changes shared settings can disturb another.
- Drag actions are not replayed, so a finding that needs one is not saved as a regression.
- There are no screenshot differentials and no device matrix. Viewport size can be changed during a run.
- Target images are not garbage collected.

See [Technical reference](technical-reference.md) for exact commands, fields, endpoints and limits.
