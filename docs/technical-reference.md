# Replay technical reference

## Requirements

- Bun 1.5 or newer.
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
| `src/server/` | Bun HTTP server, target store, settings, providers, session lifecycle and browser driver. |
| `src/qa/` | Exploration engine: notebook, turn loop, tools, roles, mission and report. |
| `src/verifier/` | Verification profile, typed oracles, model-free check lane and fresh targets. |
| `src/server/browser.ts` | Playwright driver used by exploration and checks. |
| `src/server/source.ts` | Git branch context and bounded source search and reads. |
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

The public npm package is `@nekoresearch/replay`. The package `files` allowlist ships `bin/`, `dist/`, `src/`, `web/dist/`, `skills/`, `docs/README.md`, `docs/architecture.md`, `docs/technical-reference.md`, `docs/design/`, `evals/`, `README.md` and `LICENSE`. `bun run build` builds the CLI bundle `dist/replay.js` and the web assets `web/dist/`. An installed package uses the bundle and packaged server sources; a source checkout uses `src/` directly. `prepublishOnly` runs the build. `.github/workflows/publish-cli.yml` publishes on tags matching `cli-v*` using npm trusted publishing with `id-token: write`; configure the trusted publisher on npmjs.com for package `@nekoresearch/replay`, repository `NekoResearch/replay`, workflow `publish-cli.yml`.

In a source checkout, default data files live under `<repo>/data/`. The installed package stores them under `~/.replay/data/`. The `REPLAY_WEB_*` file variables override either default.

## Target manifest

The manifest lives at `<root>/.replay/target.json`. Unknown keys, invalid types and out-of-range values fail validation with a list of issues.

| Field | Type | Requirement |
| --- | --- | --- |
| `version` | number | Must be `1`. |
| `id` | string | Matches `^[a-z0-9][a-z0-9-]{0,39}$`. |
| `name` | string | Non-empty display name. |
| `build` | object | Dockerfile or Compose build definition. |
| `entryPort` | integer | Port inside the target in `[1, 65535]`. Leave it out for an application that is used in a terminal. Required for `compose`. |
| `health` | object | Optional. Defaults to path `/` and expected status `200`. Needs `entryPort`. |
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

### Terminal applications

A `dockerfile` target without `entryPort` is used in a terminal. Replay replaces the image's entrypoint with an idle shell, so the container keeps running, and publishes no port. The image needs `sh` and `timeout`. The target is ready when a command runs in it, and healthy while the container runs.

Every tester gets `run_command` and no browser, in black-box sessions too, without a `verify.json`. Checks get the same terminal. Turning the shell off for such a session is an error. A terminal application is always tested as a fresh build, because there is no address to open.

The terminal is the application's own container, so a black-box tester could read code that is installed there. It is told not to. Nothing prevents it.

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
| `check` | `--mode <id>`, `--base <ref>`, `--claim <ids>`, `--regression <ids>`, `--attach <name>`, `--artifacts <dir>`, `--timeout-ms <n>`, `--browser-engine <engine>`, `--shell-driver <driver>`, `--fault-plan <name>` | Model-free deterministic claims and regressions with evidence. |
| `reproduce` | `--claim <file>`, `--url <url>`, `--model <id>`, `--artifacts <dir>`, `--record` | Try one claimed bug in a clean browser and print a verdict. Uses a model. `--record`, or `REPLAY_RECORD=1`, also keeps a video, a Playwright trace and `recording.json` with the steps, network calls and console lines. In `recording.json`, passwords, tokens and keys are masked by field name and common format. This is best effort, so check it before sharing. The trace and video are not masked. The trace holds cookies, `Authorization` headers, full request and response bodies and typed passwords: do not share it. The video shows the last open tab, and events from before that tab opened are listed at 0 ms. A recording that cannot be saved never changes the verdict; the reason is in `recordingError`. |
| `help`, `--help` | | Print usage. |

Argument tokens are capped at 256. Docker query commands have fixed timeouts: 15 seconds for `docker info`, 10 seconds for image or inspection queries and 30 seconds for other captures. Port allocation retries up to five times. Health polling runs every 250 milliseconds. Health probe bodies are read up to 256 KiB and then cancelled. `exec` uses `max(readyTimeoutMs, 120 seconds)`.

### Deterministic checks

`replay check --root <dir>` needs no model provider and no web server. It builds once, starts one fresh instance, evaluates the claims in `verify.json` and the saved regressions from fresh state, and destroys the instance. A regression passes when its defect no longer appears. `--claim` and `--regression` accept comma-separated ids. A check with nothing selected is a usage error.

`--attach <name>` checks an instance that is already running. Nothing is built, and the instance stays up afterwards.

Artifacts go to `<root>/.replay/.state/verify/checks/<check-id>/`: `report.json`, evidence per check, and Playwright and pytest exports when regressions are selected. The newest 20 directories are kept. `--artifacts <dir>` picks another directory. `--base` is required for `differential_json`. The default timeout is 900,000 ms, from 1,000 to 3,600,000.

The exported tests run outside Replay against `REPLAY_TARGET_URL`. The Playwright export prefers the configured `baseURL`. The pytest export falls back to `http://127.0.0.1:4174/`. An export skips scenarios it cannot express, such as shell steps; use `replay check` for those.

Exit codes: `0` passed, `1` failed or cleanup failure, `2` usage or input error, `3` blocked, `4` inconclusive. See [design/check-runner.md](design/check-runner.md).

### Trying one claim

`replay reproduce --claim claim.json --url http://127.0.0.1:3000 --model <id> --json` gives one suspected bug to a reproducer. It needs no session and no web server. Cloud runs use it to confirm a bug on a clean copy of the machine.

The file holds `{ instruction, surfaces, claim }`. `surfaces` is text or `null`. `claim` has `title`, `severity`, `steps`, `expected`, `actual`, `startPath` and an optional `signedOut`. The answer has `outcome` (`confirmed`, `not_reproduced`, `not_a_bug` or `blocked`), `reason`, `steps`, `evidence` and `costUsd`. Evidence paths are relative to `--artifacts`, which defaults to `replay-claim`. A try stops after 6 minutes, and one without a verdict is `blocked`.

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
| `REPLAY_FRESH_TARGETS_MAX` | `4` | Maximum concurrent fresh target instances across all sessions. Range `1` to `8`. |
| `REPLAY_TARGET_RUNNER_URL` | unset | Optional remote target lifecycle runner base URL. When set, fresh verification provisions and releases instances through `POST /instances` and `DELETE /instances/:instance` with the same pool caps and revision/mode validation. |
| `REPLAY_TARGET_RUNNER_TOKEN` | unset | Optional bearer token sent to the remote target lifecycle runner and never logged or stored in artifacts. |
| `REPLAY_AGENT_MODEL` | unset | Default model when none is saved in settings. |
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
| `vercel` | Vercel AI Gateway | `deepseek/deepseek-v4.1-flash` | `AI_GATEWAY_API_KEY`, `VERCEL_AI_API_KEY` |
| `gateway` | Replay gateway | `deepseek-v4.1-flash` | `REPLAY_GATEWAY_TOKEN`, with `REPLAY_GATEWAY_URL` |

Model ids use `provider/model` or `provider/model#variant`. A key saved in Settings overrides an environment key. The model used by a run is the requested model, then the model saved in Settings, then `REPLAY_AGENT_MODEL`, then the catalog default. Catalog defaults are chosen in this order among configured providers: `opencode/deepseek-v4.1-flash`, `vercel/deepseek/deepseek-v4.1-flash`, `zai/glm-4.7`, `openrouter/deepseek/deepseek-v4.1-flash-1214`, `openai/gpt-4.1-mini`, `anthropic/claude-sonnet-4-5`, `google/gemini-2.5-flash`.

A Vercel key created with **Restrict to Token Pass only** never bills beyond the pass: a spent allowance ends the run with a provider error. A rate limit that asks for a wait over 120 seconds also ends the run.

The provider catalog fetches up to 600 models per provider with a 10-second timeout, caches results for five minutes and keeps a disk cache for fallback. Settings and model cache writes use mode `0600` and atomic rename.

## Chromium

Browser runs require Chromium. The server resolves the expected executable with `chromium.executablePath()` from `playwright-core` and checks that the file exists.

`GET /api/health` returns a `chromium` object with `installed`, `executablePath`, `version` and `installCommand`. `POST /api/sessions` returns HTTP 400 with the same install command when Chromium is missing. The web app shows the missing-browser message on the Agent page.

`replay run` checks `/api/health` before creating a session. When Chromium is missing on a local server and stdin and stdout are TTYs, it asks before running `bunx playwright-core@<version> install chromium` for the server's Playwright version, then checks health again. The install command has a 10-minute timeout. Non-interactive runs and remote servers exit with the install command instead of prompting.

## HTTP API

All request bodies are JSON objects of at most 64,000 bytes. Errors return `{ "error": string }` with a 4xx or 5xx status. The API is the complete orchestration surface: clients can manage targets, read or write verification profiles and regressions, start and control sessions, read events and artifacts, and drive target runtime lifecycle operations without the Web UI or CLI. When `REPLAY_API_TOKEN` is set, every `/api/*` route requires `Authorization: Bearer <token>`.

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
| `GET /api/models` | | `{ models, providers, defaultModel, error }`. |
| `GET /api/settings` | | `{ settings }`. Public settings omit raw keys. |
| `POST`, `PUT /api/settings` | `{ model }` | `{ settings }`. The model must be in the current catalog. |
| `POST /api/providers/connect` | `{ providerId, apiKey }` | `{ settings }`. Key is saved and provider enabled. |
| `POST /api/providers/disconnect` | `{ providerId }` | `{ settings }`. Key is cleared and provider disabled. |
| `GET /api/sessions` | | `{ sessions }`. Up to 100 newest sessions. |
| `POST /api/sessions` | Session request | `201 { sessions, groupId }`. |
| `GET /api/sessions/:id` | | `{ session, events }`. |
| `GET /api/sessions/:id/notebook` | | `{ notebook }` with charters, suspected defects and their outcomes, or `null`. With `?full=1`, the whole notebook with typed secrets hidden. |
| `POST /api/sessions/:id/stop` | | `{ stopped: boolean }`. |
| `POST /api/sessions/:id/pause` | | `{ paused: boolean }`. Holds every job before its next model turn. |
| `POST /api/sessions/:id/resume` | | `{ paused: boolean }`. Continues a paused session. |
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
| `timeBudgetMs` | Integer from 120,000 to 14,400,000. Default 1,800,000. |
| `parallel` | Jobs at once in one session, `1` to `8`. Default `4`. |
| `maxTokens` | Token limit for the session. Default 100 million, at most 200 million. |
| `maxCostUsd` | Cost limit for the session in US dollars. |
| `recording` | `full` or `fast`. Default `full`. |
| `targetRoot` | Optional local target root path, up to 500 characters. Used for verification profile, fresh target lifecycle and telemetry. |
| `targetInstance` | Optional instance name matching `^[a-z0-9][a-z0-9-]{0,31}$`. Not allowed with fresh targets. |
| `notes` | Optional `{ notebook, changedFiles }` from an earlier session. Unsettled and confirmed bugs are tried again, and areas the changed files do not touch are not explored again. |
| `confirmsElsewhere` | Optional. File suspected bugs but do not reproduce them, because the caller runs `replay reproduce` on copies. |
| `verification` | Optional object: `kind` (`bootstrap`, `commit`, `pr`, `explore`), `revision`, `base`, `freshTargets`, `resetPolicy: "fresh"`, `mode`, `discoveryArms` and `driverConfig`. `bootstrap`, `commit` and `pr` require fresh targets; `explore` defaults to shared URL. `discoveryArms` is `"black-box"`, `"white-box"`, `"both"`, an array of 1 or 2 arms or a comma-separated string; defaults are black-box for bootstrap/explore, white-box for commit and both for pr. An explicit white-box arm without an attached repository fails with `400`. `driverConfig.browser` accepts `{ driver: "playwright", engine: "chromium" | "firefox" | "webkit" }`; `driverConfig.shell` accepts `{ driver: "target-exec" | "remote-http", enabled }`; `driverConfig.faults` accepts `{ plan: string | null }`. Profile `proxy_faults` is enabled by its non-empty rule list rather than a request flag. |

Fresh verification requires `targetRoot` or a saved target with `repoRoot`. It builds the target once per target root, target id and revision, allocates one dedicated target instance per session, and verifies revision, image id, mode and loopback entry URL before launching the browser. The revision must match the checked-out HEAD of the target root; a different revision is rejected before launch. Each fresh lease is released on completion, failure or stop.

`discoveryArms` creates one session per arm in the same group. Unknown top-level fields are ignored; unknown fields inside `verification` are rejected.

The response is immediate, and sessions beyond the active limit wait in a queue. A server restart continues unfinished sessions from their notebooks, up to the active limit and at most 20 sessions; any beyond that are closed as failed. Recovered fresh sessions must re-provision their bound target and fail as blocked if the revision no longer matches.

### Verification profile

An optional `.replay/target/verify.json` in the target root enables deterministic verification data. It accepts only `version: 1`, optional `shell`, `roles`, `reset`, `flows`, `gaps`, `faults`, `proxy_faults`, `fault_plans` and `claims`. No secret values are allowed; roles reference server environment variable names only.

- `shell.enabled` enables the target shell tool. `shell.allowedServices` lists 1 to 16 Compose service names; `shell.defaultService` defaults to the first allowed service and must be in the list. Shell commands always pass the profile allowlist, length, timeout and output bounds regardless of the shell driver.
- `remote-http` shell driver sends `{ action: "exec", service, command, timeoutMs, outputCharsMax }` to `REPLAY_REMOTE_RUNNER_URL` and strictly parses a bounded JSON response `{ exitCode, stdout, stderr, timedOut, truncated }`. If set, `REPLAY_REMOTE_RUNNER_TOKEN` is sent as a bearer token and never logged or stored in artifacts. The default `target-exec` driver runs inside the selected target container or Compose service. `REPLAY_FRESH_TARGETS_MAX` caps the remote lifecycle runner pool in the same way as local fresh targets.
- `roles` is up to 16 objects with `id`, optional description, `username_env` and `password_env` pairs, and an optional `login` flow with an absolute `path`, bounded CSS `username_selector`, `password_selector`, `submit_selector` and optional `success_path`.
- `claims` is up to 200 objects with `id`, `title`, `required` (default `true`), optional `role` referencing a declared role, optional `steps` and a typed `oracle`. Claims with a role authenticate from fresh state before steps; missing environment credentials or a failed login make the claim `blocked`, and credentials never enter artifacts or events.
- `faults` is an optional ordered list of up to 16 deterministic browser fault rules. Each rule has `id`, a same-origin path `match` ending in `*` or exact, `action` (`abort`, `status` or `delay`), `count` 1 to 50, optional HTTP `method`, optional `status` 100 to 599 (default 503) and optional `delayMs` 10 to 5000 (default 500). Rules matching the same path fall through in order as their remaining counts expire. Injected requests emit a `fault` log event and do not affect other origins.
- `proxy_faults` is an optional ordered list of up to 16 target-side HTTP proxy fault rules using the same rule schema. When non-empty, fresh/attached target sessions start a bounded loopback proxy in front of the target for the browser and HTTP oracles, apply method/path rules, log `proxy_fault` audit events with rule id and remaining count, reject request bodies over 1 MiB, cap upstream timeout at 30 seconds, forward after counts expire and stop the proxy when the session finalizes. Injected proxy abort rules return HTTP 502 with an `x-replay-fault` header.
- `fault_plans` is an optional object of up to 8 named plans selected with `driverConfig.faults.plan` or `replay run --fault-plan NAME`. Each plan has up to 8 ordered rules with the same schema and bounds as `faults`. Unknown plan names fail closed.
- `reset` defaults to `{ "strategy": "fresh" }`, which destroys and recreates the target instance. `{ "strategy": "endpoint", "path": "/__reset", "method": "POST" }` calls a bounded same-origin reset endpoint and probes target health; a failed reset blocks that reproduction. `{ "strategy": "snapshot" }` commits a bounded Dockerfile-container baseline before the first check and recreates from that image; it is rejected for Compose targets.
- Claim steps are typed `browser`, `shell` or `http` actions.
- Oracle kinds: `text_present`, `text_absent`, `url_contains`, `url_absent`, `detector` (`any`, `page_error`, `console_error`, `http_5xx`, `request_failure`), `shell_exit_zero`, `http_response_contains`, `http_response_absent`, `shell_stdout_contains`, `shell_stdout_absent`, `http_status` with a target-relative path and expected status, `http_json_equals` with a target-relative path, dot-separated object field and scalar expected value, `persists_after_reload` for post-reload state, `mode_parity` comparing a JSON field in the active mode and a bounded reference-mode probe instance, and `differential_json` comparing a JSON field between the current fresh target and a bounded base-revision probe built from a temporary `git archive` checkout when the verification provides `base`.

Every claim starts from fresh state. A saved regression is replayed twice: it fails when both attempts show the defect, passes when neither does, and is inconclusive otherwise. Mode parity starts at most four reference instances and removes them before the check ends.

### Session record

The type is `SessionRecord` in `src/server/types.ts`. The main fields are:

| Field | Meaning |
| --- | --- |
| `status` | `queued`, `running`, `completed`, `completed_deadline`, `failed` or `stopped`. |
| `verdict` | `passed`, `failed`, `blocked`, `inconclusive`, or `unknown` while running. |
| `arm`, `groupId` | The arm, and the group shared by both arms of one request. |
| `findings` | Confirmed defects. |
| `unverifiedFindings` | Suspected defects whose reproduction did not finish, with the reason. |
| `dismissedFindings` | Suspected defects that did not reproduce or are not defects, with the reason. |
| `checks` | Result of the deterministic lane, or `null`. |
| `duplicates` | Groups of suspected bug ids that one fix would resolve. |
| `jobs` | One entry per ended job: `id`, `role`, `state`, `startedAt`, `durationMs`, `modelMs` (waiting for the model, retries included), `toolMs`, `turns` and `steps`. At most 400. |
| `charters` | `id`, `area`, `origin` and `status` of every charter. The full text is in `report.json`. |
| `candidateReport` | Confirmed and unverified findings in one bounded list for clients. |
| `completionReason` | `completed`, `deadline` or `token_budget`. |
| `error`, `failureKind` | Cause of a failed session. |
| `source` | Branch, base, changed files and diff. White-box sessions only. |
| `artifacts` | `recordings` with one video and trace per job, `telemetry` and `report`. |
| `usage` | Tokens, cost and model turns. `estimated` is true when cost comes from list prices. |

A `Finding` has `id`, `status`, `title`, `severity`, `steps`, `expected`, `actual`, `reason`, `charterId`, `occurrences` and `evidence` paths.

Event types are `session.status`, `target.binding`, `mission`, `job`, `notebook`, `step`, `assistant`, `usage`, `log`, `recording`, `checks`, `human.pause`, `human.resume` and `session.done`. Job events carry `job` and `role`. Each event has a monotonic `seq`, a `ts` and a `data` object, and the SSE stream sends the same event.

### Agent tools

- Browser: `look`, `click`, `type`, `select`, `hover`, `drag`, `upload`, `press`, `navigate`, `history`, `scroll`, `resize`, `wait`, `tab` and `dialog`. Elements are addressed by the refs in the latest page state. Actions time out after 10 seconds.
- Shell: `run_command`, when the profile enables a shell. A terminal application always has it. For any other target, a black-box session gets it only when `driverConfig.shell.enabled` is `true`. Testers are told the allowed services, the default first. The answer holds the exit code, stdout and stderr under their own headings. Commands are 1 to 2,000 characters. A job may run 500 commands.
- HTTP: `http_request`, when the target address answers with something other than HTML. It takes a method, a path, up to 20 headers and a body of up to 8,000 characters, stays on the target origin, does not follow redirects and times out after 20 seconds. The answer holds the status line, `content-type`, `location`, `retry-after`, `allow` and up to 16,000 characters of the body. A job may send 500 requests. Values of headers and JSON fields that look like credentials are hidden everywhere, and a job that used one saves no check.
- Source, white-box only: `search_source` returns up to 60 matches, `read_source` up to 400 lines. Only files tracked by Git can be read. Paths outside the repository, `.git` and binary files are rejected.
- Role tools: `add_charters` and `finish_survey` for the surveyor, `file_suspicion`, `propose_charter` and `finish_charter` for investigators, `submit_verdict` for reproducers, `finish_planning` for the planner.

Limits per role, transcript size and the schedule are listed in [design/charter-loop.md](design/charter-loop.md#limits).

## Web routes

| Path | View |
| --- | --- |
| `/` | Agent form for selecting a target and starting a run. |
| `/targets` | Target list and search. |
| `/targets/new` | Create a target. |
| `/targets/:id` | Edit or delete a target. |
| `/sessions` | Session list with search and filters. |
| `/sessions/:id` | Findings, checks, charters, live screens, steps, timing, logs and recordings. |
| `/compare/:groupId` | Compare the black-box and white-box sessions of one request. |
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
| `run` | `--url URL` (optional for fresh verification), `--instruction TEXT`, `--parallel 1..8`, `--time-budget-ms MS`, `--max-cost-usd USD`, `--max-tokens N`, `--arms black-box\|white-box\|both`, `--fast`, `--target-root DIR`, `--target-instance NAME`, `--kind bootstrap\|commit\|pr\|explore`, `--fresh-targets\|--no-fresh-targets`, `--revision REF`, `--base REF`, `--mode ID`, `--browser-engine chromium\|firefox\|webkit`, `--shell\|--no-shell`, `--shell-driver target-exec\|remote-http`, `--fault-plan NAME`, `--notes FILE`, `--confirm-elsewhere`, `--wait`, `--timeout 1..15000`, `--json` | Start a session. With `--wait`, poll until every session is terminal. Exit code is `0` only when every session is `completed` with verdict `passed`. |
| `notebook <id>` | | Print the full notes of a session as JSON. Save them for a later `--notes`. |
| `stop <id>` | | Stop a running session. |
| `pause <id>` | | Pause every job before its next model turn. |
| `resume <id>` | | Resume a paused session. |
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
    report.json
    telemetry.json
    jobs/<job>-<time>/
      steps/<step>.jpg
      shell/<call>.txt
      video.webm
      trace.zip
```

`agent-state.json` holds the notebook and the survey login, with mode `0600`. The store writes JSON records with atomic rename. `events.jsonl` appends events up to 512,000 characters per line. Reads inspect at most the last 4,000,000 bytes and return at most 5,000 events. Artifact requests resolve inside the session artifacts directory and reject absolute paths or `..` segments.
