# Replay technical reference

## Requirements

- Bun 1.1 or newer.
- Docker Engine with Compose v2 for target commands.
- Git for revision-tagged target images. Without Git, image tags use `nogit`.
- macOS or Linux. Windows is not supported.

## Repository layout

| Path | Purpose |
| --- | --- |
| `src/manifest.ts` | Parse and validate `.replay/target.json` at the boundary. |
| `src/state.ts` | Target paths, build records, instance records and state parsing. |
| `src/target.ts` | Docker container and Compose runtime. |
| `src/verify.ts` | Build, boot, probe, reset, probe, destroy proof loop. |
| `src/telemetry.ts` | Telemetry directory preparation, lifecycle events and bounded reads. |
| `src/lock.ts` | Build and instance locks. |
| `src/proc.ts` | Bounded child process capture and timeout handling. |
| `src/replay-cli.ts` | Single `replay` command dispatcher. |
| `src/local-cli.ts` | Local `web` and `skill` commands. |
| `src/layout.ts` | Package root and per-install data root resolution. |
| `src/cli.ts` | Target command implementations behind `replay`. |
| `src/web-cli.ts` | Session HTTP client commands behind `replay`. |
| `src/server/` | Bun HTTP server, target store, settings, providers, agent loop and browser driver. |
| `src/server/agent.ts` | AI SDK tool loop, source tools and checkpoint format. |
| `src/server/browser.ts` | Chromium driver, snapshots, action tools, logs and artifacts. |
| `src/server/source.ts` | Git branch context and bounded read-only source slices. |
| `web/` | Vite React UI. |
| `skills/replay-target/` | Agent skill and full-stack pattern for authoring targets. |
| `dist/replay.js` | Generated CLI bundle published in the npm package. |
| `bin/` | `replay` executable shell wrapper. |
| `test/` | Bun tests for manifests, targets and the web server. |
| `docs/` | Public documentation. |

## Build and run

```sh
bun install
bun run build:web
bun run web
```

The server prints `Replay web: http://127.0.0.1:4174`. Run the web app after building the frontend assets. Use `bun run web:dev` for the Vite development server on port 5174, which proxies `/api` to port 4174.

From the installed package, `replay web` starts the same server using the packaged `src/server/` entry and `web/dist` assets. It accepts `--port <n>` and `--host <h>` overrides.

```sh
bun test
bun run typecheck
bun run build
```

`replay` is invoked through `bin/replay`, or installed on `PATH`. `replay --help` lists target, session, web and skill commands. `bun run replay -- --help` runs the same command through Bun.

### Package distribution

The public npm package is `@nekoresearch/replay`. The package `files` allowlist ships `bin/`, `dist/`, `src/`, `web/dist/`, `skills/`, `docs/README.md`, `docs/architecture.md`, `docs/technical-reference.md`, `README.md` and `LICENSE`. `bun run build` builds the CLI bundle `dist/replay.js` and the web assets `web/dist/`. An installed package uses the bundle and packaged server sources; a source checkout uses `src/` directly. `prepublishOnly` runs the build. `.github/workflows/publish-cli.yml` publishes on tags matching `cli-v*` using npm trusted publishing with `id-token: write`; configure the trusted publisher on npmjs.com for package `@nekoresearch/replay`, repository `NekoResearch/replay`, workflow `publish-cli.yml`.

In a source checkout, default data files live under `<repo>/data/`. The installed package stores them under `~/.replay/data/`. The `REPLAY_WEB_*` file variables override either default.

## Target manifest

The manifest lives at `<root>/.replay/target.json`. Unknown keys, invalid types and out-of-range values fail validation with a list of issues.

| Field | Type | Requirement |
| --- | --- | --- |
| `version` | number | Must be `1`. |
| `id` | string | Matches `^[a-z0-9][a-z0-9-]{0,39}$`. |
| `name` | string | Non-empty display name. |
| `build` | object | Dockerfile or Compose build definition. |
| `entryPort` | integer | Port inside the target in `[1, 65535]`. |
| `health` | object | Optional. Defaults to path `/` and expected status `200`. |
| `env` | string map | Optional. Base environment for the target. |
| `limits` | object | Optional. Runtime and timeout bounds. |
| `modes` | array | Optional. 1 to 16 modes when present. Exactly one mode must have `default: true`. If omitted, the target gets one mode named `default`. |
| `services` | array | Optional. Up to 64 service entries with `id`, `role` and `kind`. |
| `gaps` | string array | Optional. Up to 64 non-empty strings of at most 500 characters. |
| `observability` | object | Optional. Telemetry path and file names. |

### Build kinds

`build.kind` is either `dockerfile` or `compose`.

- `dockerfile`: requires `dockerfile` and `context`, both relative paths under the root without `..`. Optional `args` is a string map. Optional `target` is a Docker build target. A Dockerfile target rejects mode profiles.
- `compose`: requires `file`, a relative path to the Compose file. It rejects `dockerfile`, `context`, `args` and `target`.

### Health

`health.path` must start with `/`. `health.expectStatus` is an integer in `[100, 599]`. Both default to `/` and `200`.

### Limits

All fields are optional. Values below are defaults and accepted ranges.

| Field | Default | Range |
| --- | --- | --- |
| `buildTimeoutMs` | `900000` | `1000` to `3600000` |
| `readyTimeoutMs` | `60000` | `100` to `600000` |
| `stopTimeoutSec` | `2` | `0` to `60` |
| `cpus` | `1` | `0.1` to `64` |
| `memoryMb` | `512` | `32` to `65536` |
| `pidsLimit` | `256` | `16` to `4096` |

### Modes

Each mode has:

| Field | Type | Requirement |
| --- | --- | --- |
| `id` | string | Matches `^[a-z0-9][a-z0-9-]{0,31}$`. Unique within the manifest. |
| `default` | boolean | Optional. Exactly one mode must be true when modes are declared. |
| `profiles` | string array | Optional. Up to 16 Compose profile names. Valid only for Compose targets. |
| `env` | string map | Optional. Mode-specific environment. Overrides the top-level `env`. |
| `description` | string | Optional. |

### Services

Each service has an `id`, a `role` and a `kind`. Roles are `frontend`, `backend`, `database`, `cache`, `queue`, `worker`, `storage`, `auth`, `websocket`, `stub`, `proxy` and `other`. Kinds are `real`, `emulator`, `mock` and `stub`.

### Observability

| Field | Default | Requirement |
| --- | --- | --- |
| `telemetryDir` | `/replay/telemetry` | Clean absolute container path, at most 200 characters, no `.` or `..` segments, no commas. |
| `eventsFile` | `events.jsonl` | Filename matching `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`, not `runtime.jsonl`. |
| `proxyAccessFile` | `proxy-access.log` | Same filename rule, not `runtime.jsonl`, and different from `eventsFile`. |

### Manifest example

```json
{
  "version": 1,
  "id": "shop",
  "name": "Shop full stack",
  "build": { "kind": "compose", "file": ".replay/target/compose.yaml" },
  "entryPort": 8080,
  "health": { "path": "/healthz", "expectStatus": 200 },
  "limits": {
    "buildTimeoutMs": 900000,
    "readyTimeoutMs": 90000,
    "stopTimeoutSec": 2,
    "cpus": 1,
    "memoryMb": 512,
    "pidsLimit": 256
  },
  "modes": [
    { "id": "full", "default": true, "profiles": ["full"], "env": { "API_UPSTREAM": "api:3000" } },
    { "id": "mock", "profiles": ["mock"], "env": { "API_UPSTREAM": "mock-api:3000" } }
  ],
  "services": [
    { "id": "proxy", "role": "proxy", "kind": "real" },
    { "id": "web", "role": "frontend", "kind": "real" },
    { "id": "api", "role": "backend", "kind": "real" },
    { "id": "postgres", "role": "database", "kind": "real" },
    { "id": "mock-api", "role": "backend", "kind": "mock" }
  ],
  "gaps": ["Checkout uses a local stub"]
}
```

## Target commands

Run target commands as `replay <command>`. Every command accepts `--root <dir>` (default current directory) and `--json`; lifecycle commands that address an instance also accept `--name <name>` (default `default`).

| Command | Extra flags | Behavior |
| --- | --- | --- |
| `build` | | Build the Dockerfile image or validate the Compose file. |
| `up` | `--mode <id>`, `--port <port>`, `--no-build` | Start or converge an instance and wait for health. `--port` accepts `1024` to `65535`. |
| `status` | `--name` | Report live state and health for one instance, or all instances when `--name` is omitted. |
| `ps` | | List instances for the root. |
| `logs` | `--tail <n>`, `--service <name>` | Print the last log lines. `--tail` accepts `1` to `10000` and defaults to `100`. |
| `telemetry` | `--service`, `--kind`, `--since`, `--limit` | Read and filter merged telemetry events. `--limit` accepts `1` to `5000` and defaults to `200`. `--since` accepts epoch milliseconds or an ISO timestamp. |
| `reset` | | Destroy and recreate an instance on the same port and mode. |
| `down` | `--all` | Destroy one instance, or every instance for the root. |
| `exec` | `--service <name>`, command after `--` | Run a command inside the instance. Non-zero exit codes fail the CLI command. |
| `verify` | `--mode <id>` | Run the build, boot, probe, reset, probe and destroy loop. |
| `check` | `--mode <id>`, `--base <ref>`, `--claim <ids>`, `--regression <ids>`, `--artifacts <dir>`, `--timeout-ms <n>`, `--browser-engine <engine>`, `--shell-driver <driver>`, `--fault-plan <name>` | Model-free deterministic claims and regressions through the shared referee and evidence pipeline. |
| `help`, `--help` | | Print usage. |

Argument tokens are capped at 256. Docker query commands have fixed timeouts: 15 seconds for `docker info`, 10 seconds for image or inspection queries and 30 seconds for other captures. Port allocation retries up to five times. Health polling runs every 250 milliseconds. Health probe bodies are read up to 256 KiB and then cancelled. `exec` uses `max(readyTimeoutMs, 120 seconds)`.

### Deterministic checks

`replay check --root <dir>` requires no model provider and no running web server. It reads the target manifest, `.replay/target/verify.json` and the regression store, builds once, boots one fresh target instance, prepares snapshot reset when the profile requests it, and calls `runReferee` with an empty agent scenario and no candidates. Claims are required invariants; stored regressions are required absence checks and pass when their oracle no longer reproduces. Optional `--claim` and `--regression` flags accept comma-separated ids (default all). At most 42 regressions run per check, mirroring the referee's 30 candidate slots plus 12 regression slots. A check with no selected claims or regressions fails with a usage error rather than passing vacuously.

Default artifacts go to `<root>/.replay/.state/verify/checks/check-<epoch-ms>-<random>/`, and the newest 20 directories are retained; `--artifacts <dir>` uses an explicit directory. Each check writes `plan.json`, `scenario.json`, `report.json`, `coverage.json`, `states.json`, per-claim/regression evidence under `repro/`, and Playwright/pytest exports when regressions are selected. `--base` is required when any selected oracle is `differential_json`; `mode_parity` and fault plans use the same bounded probes and proxy as sessions. Default timeout is 900,000 ms (1,000 to 3,600,000 range). Cleanup of the instance, mode probe, base probe, fault proxy and browser runs on every path.

Exit codes: `0` passed, `1` failed or cleanup failure, `2` usage/input error, `3` blocked, `4` inconclusive and `5` unknown. Check results use the same `RefereeReport` shape and verdict laws as sessions; a verified check can pass with regressions only. See [design/check-runner.md](design/check-runner.md) for limits, fault model and napkin math.

### Target state and labels

State root: `<root>/.replay/.state/target/`.

| Path | Contents |
| --- | --- |
| `build.json` | Last build record: target id, revision, image, image id, build time and duration. |
| `instances/<name>.json` | Instance record: mode, target mode, entry port and URL, container or Compose identifiers, revision and timing. |
| `telemetry/<name>/` | Per-instance telemetry files. Cleared on start or reset, kept after `down`. |
| `overrides/<name>.yaml` | Generated Compose override for an instance. |
| `locks/` | Transient lock directories. |

Container names and Compose project names follow `replay-<target-id>-<root-hash>-<instance>`. Dockerfile image tags follow `replay-<target-id>-<root-hash>:<rev>`.

### Runtime environment

Every target service receives these variables. Do not redeclare them in the manifest.

| Variable | Value |
| --- | --- |
| `REPLAY_TARGET_ID` | Manifest `id`. |
| `REPLAY_INSTANCE` | Instance name. |
| `REPLAY_MODE` | Active target mode id. |
| `REPLAY_SERVICE` | Compose service name, or `target` in container mode. |
| `REPLAY_TELEMETRY_DIR` | Container path mounted from the per-instance telemetry directory. |

Compose targets also receive `TARGET_ENTRY_PORT` and `TARGET_INSTANCE` for Compose interpolation and proxy routing. The runtime injects the manifest environment and then the active mode environment.

### Telemetry files and query rules

- `runtime.jsonl`: lifecycle events written by the runtime. Names include `up.start`, `up.ready`, `up.error`, `target.reset` and `target.down`. Fields: `ts`, `source`, `service`, `kind`, `name`, `data`.
- Service events file: JSON Lines records with `ts`, `service`, `kind`, optional `name`, `level`, `traceId`, `spanId`, `parentSpanId` and `data`. A record is at most 16,384 characters.
- Proxy access file: JSON access records with `ts`, `service`, `kind: "access"`, `request_id`, `method`, `uri`, `status`, `request_time`, `upstream` and `traceparent`.

The telemetry reader reads the last 1,000,000 bytes of each file, parses objects, counts malformed lines, filters, sorts by timestamp and returns the last `limit` events. It reports `exists`, `files`, `malformedLines` and `truncated`. Telemetry directories are created with mode `0777`.

## Web server configuration

Default listen address: `127.0.0.1:4174`.

| Variable | Default | Effect |
| --- | --- | --- |
| `REPLAY_WEB_PORT` | `4174` | HTTP port. |
| `REPLAY_WEB_HOST` | `127.0.0.1` | Bind address. |
| `REPLAY_WEB_DATA_DIR` | `<data-root>/web-sessions` | Session store root. |
| `REPLAY_WEB_TARGETS_FILE` | `<data-root>/web-targets.json` | Target store file. |
| `REPLAY_WEB_SETTINGS_FILE` | `<data-root>/web-settings.json` | Provider key and model settings file. |
| `REPLAY_WEB_MODEL_CACHE_FILE` | `<data-root>/web-models-cache.json` | Provider model cache file. |
| `REPLAY_WEB_MAX_ACTIVE` | `5` | Maximum active sessions. Range `1` to `12`. |
| `REPLAY_FRESH_TARGETS_MAX` | `4` | Maximum concurrent fresh target instances across all sessions. Range `1` to `8`. Also bounds planner parallelism for fresh verification. |
| `REPLAY_PLANNER_MAX_DIRECTIONS` | `12` | Maximum direction count the planner may choose. Range `1` to `12`; effective parallelism is also bounded by `REPLAY_WEB_MAX_ACTIVE` and, for fresh targets, `REPLAY_FRESH_TARGETS_MAX`. Directions beyond active capacity wait in a bounded FIFO queue. |
| `REPLAY_TARGET_RUNNER_URL` | unset | Optional remote target lifecycle runner base URL. When set, fresh verification provisions and releases instances through `POST /instances` and `DELETE /instances/:instance` with the same pool caps and revision/mode validation. |
| `REPLAY_TARGET_RUNNER_TOKEN` | unset | Optional bearer token sent to the remote target lifecycle runner and never logged or stored in artifacts. |
| `REPLAY_WEB_RUN_TIMEOUT_MS` | `900000` | Per-session agent timeout. Range `10000` to `3600000`. |
| `REPLAY_WEB_URL` | `http://127.0.0.1:4174` | Server URL used by `replay` session commands. |
| `REPLAY_API_TOKEN` | unset | Optional shared bearer token. When set, every `/api/*` route requires `Authorization: Bearer <token>` and returns `401` otherwise. Session CLI commands read the same variable. |

`<data-root>` is `<repo>/data` in a source checkout and `~/.replay/data` in an installed package. In a source checkout, `startServer` creates a `Self host` target pointing at the running web app when the targets file does not exist. An existing targets file is never modified.

The optional remote target lifecycle runner receives `POST /instances` with `{ sessionId, root, targetId, revision, modeId }` and must return a strict JSON binding `{ instance, entryUrl, mode, revision, imageId?, imageFingerprint? }` within the request timeout. Release sends `DELETE /instances/:instance`. Provision and release preserve the local pool cap, reject revision or mode mismatches, abort without leaking slots, clean partially created instances on failure and stay idempotent on release.

## Providers and model settings

Supported providers:

| Provider id | Name | Default model | Environment keys |
| --- | --- | --- | --- |
| `openai` | OpenAI | `gpt-4.1-mini` | `OPENAI_API_KEY` |
| `anthropic` | Anthropic | `claude-sonnet-4-5` | `ANTHROPIC_API_KEY` |
| `google` | Google | `gemini-2.5-flash` | `GEMINI_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY` |
| `openrouter` | OpenRouter | `deepseek/deepseek-v4.1-flash-1214` | `OPENROUTER_API_KEY` |
| `zai` | Z.AI | `glm-4.7` | `ZAI_API_KEY` |
| `opencode` | OpenCode (Go subscription) | `deepseek-v4.1-flash` | `OPENCODE_API_KEY` |

Model ids use `provider/model` or `provider/model#variant`. A key saved in Settings overrides an environment key. The model used by a run is the requested model, then the model saved in Settings, then `REPLAY_AGENT_MODEL`, then the catalog default. Catalog defaults are chosen in this order among configured providers: `opencode/deepseek-v4.1-flash`, `zai/glm-4.7`, `openrouter/deepseek/deepseek-v4.1-flash-1214`, `openai/gpt-4.1-mini`, `anthropic/claude-sonnet-4-5`, `google/gemini-2.5-flash`.

The provider catalog fetches up to 600 models per provider with a 10-second timeout, caches results for five minutes and keeps a disk cache for fallback. Settings and model cache writes use mode `0600` and atomic rename.

## Chromium

Browser runs require Chromium. The server resolves the expected executable with `chromium.executablePath()` from `playwright-core` and checks that the file exists.

`GET /api/health` returns a `chromium` object with `installed`, `executablePath`, `version` and `installCommand`. `POST /api/sessions` returns HTTP 400 with the same install command when Chromium is missing. The web app shows the missing-browser message on the Agent page.

`replay run` checks `/api/health` before creating a session. When Chromium is missing on a local server and stdin and stdout are TTYs, it asks before running `bunx playwright-core@<version> install chromium` for the server's Playwright version, then checks health again. The install command has a 10-minute timeout. Non-interactive runs and remote servers exit with the install command instead of prompting.

## HTTP API

All request bodies are JSON objects of at most 64,000 bytes. Errors return `{ "error": string }` with a 4xx or 5xx status. The API is the complete orchestration surface: clients can manage targets, read or write verification profiles and regressions, preview plans, start and control sessions, read events and artifacts, and drive target runtime lifecycle operations without the Web UI or CLI. When `REPLAY_API_TOKEN` is set, every `/api/*` route requires `Authorization: Bearer <token>`.

| Method and path | Request | Response |
| --- | --- | --- |
| `GET /api/health` | | Server health, selected model, configuration state, active and maximum sessions, and `chromium` `{ installed, executablePath, version, installCommand }`. |
| `GET /api/targets` | | `{ targets }`. |
| `POST /api/targets` | `{ name, url, description?, repoRoot? }` | `201 { target }`. |
| `GET /api/targets/:id` | | `{ target }`. |
| `PATCH`, `PUT /api/targets/:id` | Partial `{ name, url, description, repoRoot }` | `{ target }`. |
| `DELETE /api/targets/:id` | | `{ deleted: true }`. |
| `GET /api/targets/:id/profile` | Optional `root` query | `{ profile }` from `.replay/target/verify.json`. |
| `PUT`, `POST /api/targets/:id/profile` | Verification profile object; optional `root` query | `{ profile }` after validation and atomic write. |
| `GET /api/targets/:id/regressions` | Optional `root` query | `{ regressions }` from the target's regression pack. |
| `GET /api/targets/:id/runtime/instances` | Optional `root`, `name` query | `{ reports }` for target instances. |
| `POST /api/targets/:id/runtime/build` | Optional `root` | `{ targetId, image, imageId, rev, buildMs }`. |
| `POST /api/targets/:id/runtime/up` | Optional `root`; `{ name?, port?, mode?, skipBuild? }` | Instance state with `created`. |
| `POST /api/targets/:id/runtime/down` | Optional `root`; `{ name?, all? }` | `{ destroyed }`. |
| `POST /api/targets/:id/runtime/reset` | Optional `root`; `{ name? }` | Instance state with `resetMs`. |
| `POST /api/targets/:id/runtime/verify` | Optional `root`; `{ mode? }` | Full build, boot, probe, reset and destroy report. |
| `POST /api/targets/:id/runtime/exec` | Optional `root`; `{ name?, service?, command, timeoutMs?, outputCharsMax? }` | Bounded `{ code, stdout, stderr, timedOut, truncated, durationMs }`. |
| `GET /api/targets/:id/runtime/logs` | Optional `root`, `name`, `service`, `tail` query | `{ text }`. |
| `GET /api/targets/:id/runtime/telemetry` | Optional `root`, `name`, `service`, `kind`, `since`, `limit` query | Telemetry read result. |
| `POST /api/plans` | Session request; `instruction` optional for preview | `{ plan, source, verification, targetRoot, targetInstance, planning }`. Same validation, arms, risk planner and verification planner as session start, without creating sessions. `planning` is the risk-planner result or `null`. |
| `GET /api/models` | | `{ models, providers, defaultModel, error }`. |
| `GET /api/settings` | | `{ settings }`. Public settings omit raw keys. |
| `POST`, `PUT /api/settings` | `{ model }` | `{ settings }`. The model must be in the current catalog. |
| `POST /api/providers/connect` | `{ providerId, apiKey }` | `{ settings }`. Key is saved and provider enabled. |
| `POST /api/providers/disconnect` | `{ providerId }` | `{ settings }`. Key is cleared and provider disabled. |
| `GET /api/sessions` | | `{ sessions }`. Up to 100 newest sessions. |
| `POST /api/sessions` | Session request | `201 { sessions, groupId }`. |
| `GET /api/sessions/:id` | | `{ session, events }`. |
| `POST /api/sessions/:id/stop` | | `{ stopped: boolean }`. |
| `POST /api/sessions/:id/pause` | | `{ paused: boolean }`. Holds the next agent browser or shell action. |
| `POST /api/sessions/:id/resume` | | `{ paused: boolean }`. Releases paused actions. |
| `POST /api/sessions/:id/takeover` | `{ action, args? }` | Runs one audited browser action while paused; `409` when not paused or inactive. |
| `GET /api/sessions/:id/events` | Header `Last-Event-ID` or query `after` | Server-Sent Events stream. |
| `GET /api/sessions/:id/artifacts` | | `{ artifacts: [{ path, bytes, modifiedAt }] }`, bounded manifest. |
| `GET /api/sessions/:id/artifacts/:path` | Relative path under the session artifacts directory | File response with a fixed content type. |

Target values: `name` is 1 to 80 characters, `url` is a valid HTTP or HTTPS URL of at most 2,000 characters, `description` is at most 1,000 characters and is stored as `null` when empty. `repoRoot` is optional, must be an absolute path of at most 500 characters, and is stored as `null` when empty. Up to 500 targets are stored.

### Session request

`POST /api/sessions` accepts:

| Field | Requirement |
| --- | --- |
| `label` | Optional UI-only session label, 1 to 200 characters without control characters. Never sent to the agent. |
| `instruction` | 1 to 4,000 characters. Required. |
| `targetId` | Optional saved target id. When present, its URL and repository root are used. |
| `targetUrl` | HTTP or HTTPS URL when `targetId` is absent. Up to 2,000 characters. |
| `model` | Optional `provider/model#variant` from the current catalog. |
| `maxSteps` | Integer `1` to `60`. Default `40`. |
| `directions` | `"auto"` or integer `1` to `12`. Default `"auto"`: the verification planner partitions selected claims/regressions across planner-chosen directions using host capacity and writes them to `plan.json`. Explicit numbers override the count up to capacity limits. |
| `recording` | `full` or `fast`. Default `full`. |
| `targetRoot` | Optional local target root path, up to 500 characters. Used for verification profile, fresh target lifecycle and telemetry. |
| `targetInstance` | Optional instance name matching `^[a-z0-9][a-z0-9-]{0,31}$`. Not allowed with fresh targets. |
| `verification` | Optional object: `kind` (`bootstrap`, `commit`, `pr`, `explore`), `revision`, `base`, `freshTargets`, `resetPolicy: "fresh"`, `mode`, `discoveryArms` and `driverConfig`. `bootstrap`, `commit` and `pr` require fresh targets; `explore` defaults to shared URL. `discoveryArms` is `"black-box"`, `"white-box"`, `"both"`, an array of 1 or 2 arms or a comma-separated string; defaults are black-box for bootstrap/explore, white-box for commit and both for pr. An explicit white-box arm without an attached repository fails with `400`. `driverConfig.browser` accepts `{ driver: "playwright", engine: "chromium" | "firefox" | "webkit" }`; `driverConfig.shell` accepts `{ driver: "target-exec" | "remote-http", enabled }`; `driverConfig.faults` accepts `{ plan: string | null }`. Profile `proxy_faults` is enabled by its non-empty rule list rather than a request flag. |

Fresh verification requires `targetRoot` or a saved target with `repoRoot`. It builds the target once per target root, target id and revision, allocates one dedicated target instance per direction, and verifies revision, image id, mode and loopback entry URL before launching the browser. The revision must match the checked-out HEAD of the target root; a different revision is rejected before launch. Each fresh lease is released on completion, failure or stop.

The verification planner owns direction allocation. It computes effective parallelism from active-session capacity, fresh-target capacity and `REPLAY_PLANNER_MAX_DIRECTIONS`, then partitions selected claims and regression scenarios across planned directions listed in `plan.json` (`directions[]` with id, label, brief, claimIds, regressionIds, roleIds, arm, source, riskHypotheses, entryPaths, scope, suggestedChecks, priority and per-direction browser/source/shell budgets). When no profile work exists, it builds directions for the resolved discovery arms. Black-box directions use bounded exploration lenses (Primary flows, Edge cases, Navigation and stubs, State and reliability, Auth and roles, Data and persistence, Errors and recovery, Integration contracts) and never receive source context, diffs or `read_file`. White-box directions use the same lenses when no code-aware plan exists. When at least one white-box arm is requested, changed files exist and no profile claims/regressions are present, the server first runs a model-backed risk planner over the bounded branch diff and repository excerpts; it validates, deduplicates, ranks and caps up to 8 typed code-risk directions with runtime risk hypotheses, target-relative entry paths, repository scope and suggested oracle templates. A planner failure records `plannerError` and falls back to white-box lens directions. `directions.json` records the selected direction, full plan, risk plan, dropped directions and planner error. Each planned direction becomes one session; sessions beyond active capacity wait in a bounded FIFO queue (`MAX_PENDING_SESSIONS = 64`) and start as slots free. All sessions in a group share a `groupId`. The Web UI and CLI both use this same request planner, source-context pipeline and backend agent loop; the UI exposes verification kind including `pr`, discovery arms, directions, revision, base, mode, browser engine, shell driver and fault plan.

If a session is active and the server has capacity, the response is immediate. Session events continue on the SSE stream. A server restart recovers unfinished sessions from their records and checkpoints, up to the active limit and at most 20 sessions. Recovered fresh sessions must re-provision their bound target and fail as blocked if the revision no longer matches.

### Verification profile

An optional `.replay/target/verify.json` in the target root enables deterministic verification data. It accepts only `version: 1`, optional `shell`, `roles`, `reset`, `flows`, `gaps`, `faults`, `proxy_faults`, `fault_plans` and `claims`. No secret values are allowed; roles reference server environment variable names only.

- `shell.enabled` enables the target shell tool. `shell.allowedServices` lists 1 to 16 Compose service names; `shell.defaultService` defaults to the first allowed service and must be in the list. Shell commands always pass the profile allowlist, length, timeout and output bounds regardless of the shell driver.
- `remote-http` shell driver sends `{ action: "exec", service, command, timeoutMs, outputCharsMax }` to `REPLAY_REMOTE_RUNNER_URL` and strictly parses a bounded JSON response `{ exitCode, stdout, stderr, timedOut, truncated }`. If set, `REPLAY_REMOTE_RUNNER_TOKEN` is sent as a bearer token and never logged or stored in artifacts. The default `target-exec` driver runs inside the selected target container or Compose service. `REPLAY_FRESH_TARGETS_MAX` caps the remote lifecycle runner pool in the same way as local fresh targets.
- `roles` is up to 16 objects with `id`, optional description, `username_env` and `password_env` pairs, and an optional `login` flow with an absolute `path`, bounded CSS `username_selector`, `password_selector`, `submit_selector` and optional `success_path`.
- `claims` is up to 200 objects with `id`, `title`, `required` (default `true`), optional `role` referencing a declared role, optional `steps` and a typed `oracle`. Claims with a role authenticate from fresh state before steps; missing environment credentials or a failed login make the claim `blocked`, and credentials never enter artifacts or events.
- `faults` is an optional ordered list of up to 16 deterministic browser fault rules. Each rule has `id`, a same-origin path `match` ending in `*` or exact, `action` (`abort`, `status` or `delay`), `count` 1 to 50, optional HTTP `method`, optional `status` 100 to 599 (default 503) and optional `delayMs` 10 to 5000 (default 500). Rules matching the same path fall through in order as their remaining counts expire. Injected requests emit a `fault` log event and do not affect other origins.
- `proxy_faults` is an optional ordered list of up to 16 target-side HTTP proxy fault rules using the same rule schema. When non-empty, fresh/attached target sessions start a bounded loopback proxy in front of the target for the browser and HTTP oracles, apply method/path rules, log `proxy_fault` audit events with rule id and remaining count, reject request bodies over 1 MiB, cap upstream timeout at 30 seconds, forward after counts expire and stop the proxy when the session finalizes. Injected proxy abort rules return HTTP 502 with an `x-replay-fault` header.
- `fault_plans` is an optional object of up to 8 named plans selected with `driverConfig.faults.plan` or `replay run --fault-plan NAME`. Each plan has up to 8 ordered rules with the same schema and bounds as `faults`. Unknown plan names fail closed.
- `reset` defaults to `{ "strategy": "fresh" }`, which destroys and recreates the target instance. `{ "strategy": "endpoint", "path": "/__reset", "method": "POST" }` calls a bounded same-origin reset endpoint and probes target health; a failed reset blocks that reproduction. `{ "strategy": "snapshot" }` commits a bounded Dockerfile-container baseline before the agent runs and recreates from that image; it is rejected for Compose targets.
- Claim and candidate steps are bounded to 80 typed `browser` or `shell` actions. A confirmed candidate with more than one step is delta-shrunk against fresh state for at most six reset attempts while preserving the same oracle result.
- Oracle kinds: `text_present`, `text_absent`, `url_contains`, `url_absent`, `detector` (`any`, `page_error`, `console_error`, `http_5xx`, `request_failure`), `shell_exit_zero`, `shell_stdout_contains`, `shell_stdout_absent`, `http_status` with a target-relative path and expected status, `http_json_equals` with a target-relative path, dot-separated object field and scalar expected value, `persists_after_reload` for post-reload state, `metamorphic_unchanged` for shell-observed invariants before and after scenario steps, `mode_parity` comparing a JSON field in the active mode and a bounded reference-mode probe instance, and `differential_json` comparing a JSON field between the current fresh target and a bounded base-revision probe built from a temporary `git archive` checkout when the verification provides `base`.

The referee evaluates required claims from fresh state, adds detector candidates when browser detectors fire, and reproduces every candidate from fresh state up to two times. Mode parity probes start at most four bounded reference-mode target instances and remove them before the session finalizes. A candidate is confirmed only when its typed oracle matches after replay. Confirmed findings require at least one reproduction; unreproduced candidates stay quarantined. Reproduction is deterministic only when both bounded attempts reproduce the oracle; flaky findings remain confirmed for the session verdict but are not promoted to the regression gate. Confirmed candidates are promoted to a bounded regression pack at `<targetRoot>/.replay/.state/verify/regressions.json`; commit and PR runs select up to 12 impact-matched regressions and record a `passed`, `confirmed` or `quarantined` outcome for each. Sessions with a regression pack also write `artifacts/exports/regressions.playwright.ts` and `artifacts/exports/regressions.pytest.py`, embedding the exact scenario steps and oracle data.

### Session record

```ts
interface SessionRecord {
  id: string;
  instruction: string;
  targetUrl: string;
  maxSteps: number;
  targetRoot: string | null;
  targetInstance: string | null;
  targetId?: string | null;
  targetName?: string | null;
  targetDescription?: string | null;
  source?: {
    repoRoot: string;
    branch: string;
    revision: string;
    baseBranch: string | null;
    changedFiles: string[];
    diffStat: string;
    diff: string;
    dirty: boolean;
    truncated: boolean;
  } | null;
  groupId?: string | null;
  direction?: string | null;
  directionId?: string | null;
  arm?: "black-box" | "white-box" | null;
  directionBudget?: { browserActions: number; sourceReads: number; shellCalls: number } | null;
  recording?: "full" | "fast";
  verification?: {
    kind: "bootstrap" | "commit" | "pr" | "explore";
    requestedRevision: string | null;
    revision: string;
    base: string | null;
    freshTargets: boolean;
    resetPolicy: "fresh";
    mode: string | null;
    discoveryArms: ("black-box" | "white-box")[];
    driverConfig: {
      browser: { driver: "playwright"; engine: "chromium" | "firefox" | "webkit" };
      shell: { driver: "target-exec" | "remote-http"; enabled: boolean | null };
    };
  } | null;
  targetBinding?: {
    fresh: boolean;
    instance: string;
    entryUrl: string;
    mode: string;
    revision: string;
    imageId: string | null;
    imageFingerprint: string | null;
  } | null;
  model: string;
  status: "queued" | "running" | "completed" | "failed" | "stopped";
  verdict: "passed" | "failed" | "blocked" | "inconclusive" | "unknown";
  summary: string | null;
  findings: Finding[];
  quarantinedFindings?: Finding[];
  referee?: {
    version: 1;
    mode: "ad-hoc" | "verified";
    verdict: "passed" | "failed" | "blocked" | "inconclusive";
    summary: string;
    claims: { claimId: string; required: boolean; outcome: string; reason: string }[];
    candidates: {
      candidateId: string;
      title: string;
      severity: "blocker" | "major" | "minor" | "note";
      outcome: "confirmed" | "quarantined";
      attempts: number;
      reproduced: number;
      reason: string;
    }[];
    confirmedFindings: number;
    quarantinedFindings: number;
    detectorIssues: number;
    coverageMet: boolean;
    budgetExhausted: boolean;
    runtimeBlocked: boolean;
  } | null;
  error: string | null;
  startedAt: number;
  finishedAt: number | null;
  durationMs: number | null;
  stepCount: number;
  artifacts: {
    video: string | null;
    trace: string | null;
    telemetry: string | null;
    scenario?: string | null;
  };
  usage?: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    costUsd: number | null;
    estimated: boolean;
    steps: number;
  };
}
```

A `Finding` has optional `id`, `title`, `severity` (`blocker`, `major`, `minor` or `note`), `steps`, `expected`, `actual`, optional `reproduction` (`attempts`, `reproduced`, `outcome`, `reason`) and optional hashed `evidence` links (`path`, `sha256`, `bytes`).

Session event types include `driver`, `initial_state`, `target.binding`, `source`, `plan`, `directions`, `step`, `shell`, `log`, `discovery_plan`, `finding_candidate`, `finding_candidate_rejected`, `scenario_overflow`, `assistant`, `usage`, `finish`, `referee`, `result`, `error`, `artifacts`, `human.pause`, `human.resume`, `human.action`, `session.status` and `session.done`. Log events have channels including `console`, `network`, `pageerror`, `blocked` and `fault`. Each event has a monotonic `seq`, a `ts` and a `data` object. The SSE stream sends the same event as `id: <seq>` and a JSON `data:` line. It sends a comment heartbeat every 15 seconds and closes after `session.done`.

### Browser and shell tools and recording

Tool names: `snapshot`, `click`, `type`, `press`, `navigate`, `scroll`, `back`, `reload`, `shell` (when enabled), `read_file` (white-box arm only), `submit_discovery_plan` (discovery sessions), `propose_finding` and `finish`.

- Browser snapshots include the URL, title, up to 90 interactive elements and up to 5,000 characters of visible text. Element references match `^e\d{1,4}$`. Snapshots are truncated at 12,000 characters.
- Click and fill actions use a 5-second timeout. Navigation waits for `domcontentloaded` with a 15-second timeout. Scroll accepts `up`, `down`, `left`, `right`, `top` or `bottom` and clamps `amount` to `[50, 2000]`.
- Requests to origins outside the target origin are aborted and logged. Navigate accepts same-origin URLs or relative paths only.
- Shell runs only inside an allow-listed target service through the target runtime. Command strings are 1 to 2,000 characters, timeout is 1,000 to 60,000 ms with default 20,000 ms, returned output is capped at 16,000 characters and each artifact at 32,768 bytes. A session is capped at 30 shell calls and 120,000 ms total shell time; counters persist across checkpoints. Shell execution never runs on the host.
- `propose_finding` records a candidate with a typed oracle and the number of recorded scenario steps. It does not confirm a finding. In discovery sessions, snapshot, detector and HTTP status/JSON oracles are evaluated immediately against the current observation and browser-context HTTP response; a mismatch is rejected with `finding_candidate_rejected` so the agent can correct the oracle before finishing.
- Browser-generated `Failed to load resource` console notices (for HTTP 4xx/5xx or network failures) are logged as console/network events but do not feed the `console_error` detector. `console_error` means application JavaScript console errors only; `http_5xx` and `request_failure` remain separate structured detectors, and explicit HTTP oracles/claims must assert expected 4xx behavior. This separates transport responses from JavaScript defects instead of treating browser console noise as an application bug.
- Click and type scenario steps store the pre-action `targetRole` and `targetLabel` alongside `ref`. Fresh-state replay prefers the semantic role/name locator with label/placeholder fallbacks when present, uses a 12-second action timeout and waits for DOM load after actions, so replay does not depend only on ephemeral `eN` refs.
- `finish.findings` are ignored when typed candidates were already recorded, avoiding duplicate quarantine entries.
- Referee shrinking stops when less than 20 seconds remain before the referee deadline and never sets `budgetExhausted` merely because optional shrinking ran out of time. `budgetExhausted` is reserved for work actually skipped or not started because the deadline or session budget was exhausted.
- Discovery sessions (no profile claims and `REPLAY_DISCOVERY_REDESIGN` not set to `0`) build a deterministic prepass from the initial snapshot: an element inventory, up to five checklist checks, standard invariants and the bounded oracle template library. Browser and shell tools stay locked until `submit_discovery_plan` accepts 1 to 5 checks with unique ids, known templates, 1 to 10 steps and 1 to 5 priority. Loop/progress notices warn after repeated unchanged states, and the last two browser actions carry a finish-reserve notice. The accepted prepass and plan are written to `discovery.json` and `discovery-plan.json`.
- Full recording captures video, a Playwright trace and per-step screenshots. Fast recording skips video and trace and keeps screenshots, snapshots and logs.
- Console warnings and errors, page errors, failed fetch, XHR or document requests and HTTP 5xx responses feed browser detectors and log events.

Agent limits: each tool result is truncated to 16,000 characters. Source reads are bounded to 12 calls, 240 lines and 12,000 characters per call; initial user prompts are capped at 48,000 characters. Candidate proposals are capped at 30, scenario steps at 80 and evidence links at 32 per finding. A checkpoint keeps up to 200 messages, 1,200,000 characters, shell counters, scenario steps, candidates and budget flags. Each model step has at most 8 model iterations beyond `maxSteps`. The model retries up to two times. If the action budget is reached without `finish`, the referee treats the budget as exhausted and cannot return `passed`. Referee time is capped at five minutes and each candidate has at most two fresh reproduction attempts.

## Web routes

| Path | View |
| --- | --- |
| `/` | Agent form for selecting a target and starting a run. |
| `/targets` | Target list and search. |
| `/targets/new` | Create a target. |
| `/targets/:id` | Edit or delete a target. |
| `/sessions` | Session list with search and filters. |
| `/sessions/:id` | Session result, timeline, screenshots, step details, logs, trace and video. |
| `/compare/:groupId` | Compare sessions in one direction group, including per-claim outcomes and confirmed findings. |
| `/agents` | Instructions for connecting external coding agents to the CLI. |
| `/settings/providers` | Provider keys and model catalog. |
| `/settings/general` | General settings. |

The app uses `localStorage` for the selected target, cached query state and UI preferences. Keyboard shortcuts use `1` to `5` for routes, `Cmd+K` or `Ctrl+K` for search, and `?` for the shortcut list.

## Session commands

Run session commands as `replay <command>`. They call the same HTTP API. Set `REPLAY_WEB_URL` to target another server.

| Command | Options | Effect |
| --- | --- | --- |
| `health` | | Print `/api/health`. |
| `list` | `--json` | List sessions. |
| `show <id>` | `--json` | Show one session and its step events. |
| `run` | `--url URL` (optional for fresh verification), `--instruction TEXT`, `--directions auto\|1..12`, `--arms black-box\|white-box\|both`, `--max-steps 1..60`, `--fast`, `--target-root DIR`, `--target-instance NAME`, `--kind bootstrap\|commit\|pr\|explore`, `--fresh-targets\|--no-fresh-targets`, `--revision REF`, `--base REF`, `--mode ID`, `--browser-engine chromium\|firefox\|webkit`, `--shell\|--no-shell`, `--shell-driver target-exec\|remote-http`, `--fault-plan NAME`, `--wait`, `--timeout 1..900`, `--json` | Start a session. With `--wait`, poll until every session is terminal. Exit code is `0` only when every session is `completed` with verdict `passed`. |
| `stop <id>` | | Stop a running session. |
| `pause <id>` | | Pause before the next agent browser or shell action. |
| `resume <id>` | | Resume a paused session. |
| `takeover <id> <action> [--args JSON]` | | Run one audited browser action while paused. Flags include `--ref`, `--text`, `--key`, `--url`, `--direction` and `--amount`. |
| `settings` | `--json` | Print public settings. |

## Local commands

Start the packaged server and web app with:

```sh
replay web [--port <n>] [--host <h>]
```

`replay web` runs the packaged `src/server/server.ts` entry from the package root and serves `web/dist`. It exits with the server exit code.

Install the bundled `replay-target` skill for coding agents with:

```sh
replay skill install [--agent <name>|all] [--dir <skills-dir>]
replay skill path
```

With no `--dir`, `replay skill install` copies `skills/replay-target` into the standard skill directories for all supported agents: OpenCode (`~/.config/opencode/skills`), Claude Code (`~/.claude/skills`), Cursor (`~/.cursor/skills`), Codex (`~/.codex/skills`) and the generic `~/.agents/skills`. `--agent` accepts one or more comma-separated agent names or `all`. `--dir` installs into `<dir>/replay-target` instead. An existing `replay-target` skill directory at the destination is replaced atomically.

## Session storage

```text
data/web-sessions/<session-id>/
  session.json
  events.jsonl
  agent-state.json
  artifacts/
    scenario.json
    plan.json
    report.json
    coverage.json
    states.json
    discovery.json
    discovery-plan.json
    directions.json
    exports/
      regressions.playwright.ts
      regressions.pytest.py
    steps/0000.png
    steps/<step>.png
    shell/shell-0001.txt
    repro/<candidate-or-claim>/steps/<step>.png
    video.webm
    trace.zip
    telemetry.json
```

The store writes JSON records with atomic rename. `events.jsonl` appends events up to 512,000 characters per line. Reads inspect at most the last 4,000,000 bytes and return at most 5,000 events. Artifact requests resolve inside the session artifacts directory and reject absolute paths or `..` segments.
