---
name: replay-target
description: Analyze an application repository and build a fast Docker Compose target so agents can boot the whole app with every production dependency, drive it end to end, switch services on and off by mode (full stack or mock backend), reset it and destroy it. Use when onboarding any repo for autonomous verification, authoring or fixing .replay/target.json, or turning a repo with frontend, backend, databases, workers or third-party APIs into a disposable target.
---

# Replay target

A target is a disposable, hermetic, full-stack deployment of an app. It contains every service the app needs to run in production behind one loopback entry URL, plus named modes that toggle services on and off. The default `full` mode runs the real stack. The `mock` mode keeps the real frontend alive against a contract-faithful mock backend so every UI flow still works with the backend switched off.

Use **Docker only** for now. Compose mode is the default for any app with an API, database, cache, queue, worker, auth, storage or websocket. Use container mode only for a static frontend with zero backend services.

Record every external boundary that cannot run locally as a stub service and in `gaps`. A target that only serves the frontend is a frontend target, not a full target.

## Speed contract: separate agent time from bootstrap time

Onboarding must be fast in agent work, but it must not kill healthy machine work. Track two clocks from the start timestamp:

- **Agent time:** preflight, inventory, authoring, reading logs, debugging, probing and reporting. Target: under 5 minutes of agent work on an idle host. Budgets: preflight+inventory 60s, authoring 90s, debug/proof/report 150s.
- **Bootstrap time:** Docker pull/build, migrations, app startup/health, reset and down. `replay verify` reports `buildMs`, `readyMs`, `resetMs` and `downMs`; record those separately in `REPORT.md`.
- **Target:** first passing `verify` with under 5 minutes of agent time. Total wall time may exceed 5 minutes when the codebase build, image pull or migrations are inherently slow; that is a bootstrap cost, not an agent failure. Do not call the skill slow or kill a healthy build for passing 300 seconds of wall time.
- **Batch every turn.** Run independent shell and read calls in parallel in one assistant turn. Aim for at most 8 assistant turns total: preflight+inventory, optional targeted read, plan+questions, one parallel write batch, one build/verify call, one proof/report turn. Never make one tool call per turn when calls are independent.
- **Never read Replay internals.** Use this skill, `references/stack-pattern.md` and `replay --help`. Never read `replay/src/*` or other repos outside the target repo.
- **Ask early, ask once.** If a required fact is missing, stop and ask the developer in one batched message before writing files. Do not guess product behavior, credentials or external API contracts, and do not search more than 60 seconds for one missing fact. See the developer question gate below.
- **Bounded inventory.** One parallel batch across top-level docs, manifests, package-manager config, Dockerfiles, compose, env examples, scripts, routes, ORM/migration config and infra configs. Exclude `node_modules`, `.git`, `dist`, `build`, `vendor`, coverage and generated output. Never read lockfiles line by line or dump whole large files. **Hard read budget: at most 6 files before writing**, and never read framework/internal source or more than 2 application source files. Read only the first ~120 lines of README; skip the `docs/` tree unless the README names a required command/env there. Stop inventory at 45 seconds. Do not run `docker pull`, `docker manifest inspect`, or `docker run --rm ...` on images during inventory; write the target first and let compose build/pull once. Only inspect image metadata with `docker image inspect` if the image is already local.
- **Do not reverse-engineer the app.** Use only facts from top-level docs, manifests, compose/Dockerfile, env examples, and `--help`. If health route, startup flags, migrations or telemetry hooks are not documented there, use the smallest conventional default (`/` health with expectStatus 200, documented start command, framework auto-migrations) and record a gap instead of inspecting `core/`, `apis/`, `packages/` or framework internals.
- **One authoring pass.** Decide the stack map first, then write all files from `references/stack-pattern.md` in one parallel write batch. Prefer adapting an existing repo compose/Dockerfile over writing new ones. Record `start_epoch`, `bootstrap_start_epoch` and `bootstrap_end_epoch` around each build/verify and put both agent and bootstrap timings in `REPORT.md`.
- **Progress-aware waiting.** Run long builds, pulls, migrations and boots once (foreground with the manifest timeout or a harness background job). Check progress no more than every 20 to 30 seconds by comparing log size/tail or container health/restart state, never by reading full logs repeatedly. Keep waiting while layers download, compile output advances, migrations run or health changes, up to manifest `buildTimeoutMs`/`readyTimeoutMs`. Stop that attempt only if output and state have not changed for 90 seconds across two checks (stall), the container exits/restarts repeatedly, or the manifest timeout hits. Never restart a command that is still running, and never apply a blanket 120-second kill to a healthy source build.
- **Package-manager policy gate.** Before the first build, inspect `pnpm-workspace.yaml`, `.npmrc`, `angular.json`/`nx.json`, `package.json` scripts and CI config for slow release-age/compliance checks such as `minimumReleaseAge`, `minimumReleaseAgeExclude`, `trustPolicy`, `audit`, `verify-deps-before-run` or update notifiers. A release-age check can stall the first build for many minutes. In the disposable target Dockerfile only, strip or disable those settings before installing (for pnpm: remove the `minimumReleaseAge*` lines inside the image and install with `--frozen-lockfile --trust-lockfile --prefer-offline`; set `CI=true` and `COREPACK_ENABLE_DOWNLOAD_PROMPT=0`). Never edit the application source tree.
- **Fast source builds.** Copy workspace manifests and the lockfile before source and keep install steps before source copy so dependency layers cache. Add a Dockerfile-specific ignore file (or root `.dockerignore` when absent) before the first build, excluding `.git`, `node_modules`, build caches and `.replay/.state`; otherwise runtime state and telemetry writes enter the build context and invalidate the app image on every verify/reset. Reuse the repo's Dockerfile stages and pinned base images. Prefer images already present locally; pin new tags once. Do not block authoring on a separate `docker pull` step; let `compose build` pull in the same call or run pulls in parallel with writes. If the repo's own docs or compose publish an official app image for self-hosting, use that image for the first target to keep agent time inside target and record a source-fidelity gap in `REPORT.md`; build from source when no official image exists or the developer asks for source fidelity. A slow but progressing source build is acceptable; let it finish and report its `bootstrapMs`/`buildMs` rather than calling the onboarding failed.
- **Stop after the first PASS.** When `replay verify` returns `ok: true` and `cleanedUp: true`, do not edit files, re-run verify, or optimize timings. Start the persistent `agent` instance, run one bounded probe command (health plus one documented read/write or login), write `REPORT.md` and report `entryUrl`. Do not chase multi-step UI/CSRF/API-token flows or exploratory CRUD; if the only write path needs a long settings flow, prove health/login/read and record the write-flow gap for the QA agent.
- **Generated secrets and env validation.** Use the exact format the app validates for generated keys (for example `openssl rand -hex 32` for 64 hexadecimal characters); never use human-readable placeholder strings for `SECRET_KEY`, `APP_SECRET` or encryption keys. Set only required startup env documented by the repo; do not copy optional `.env.template` feature toggles that may be invalid for the installed version.
- **Debug loop bound.** If compose up fails, run one bounded command to capture the failing service's actual error (for example `docker compose ... up --abort-on-container-exit` or `replay logs`), fix one root cause, and retry. Never run ad-hoc `docker run --rm` tests or more than two debug retries. Do not start a new debug edit/verify attempt after agent time exceeds 300 seconds; if a healthy build/boot is already progressing, let it finish instead.
- **Non-root official images:** if wrapping an image with an entrypoint script, inspect its final `USER`. Copy or chmod the wrapper as root (switch `USER root` then restore the original user) or place it in a user-writable directory; `COPY --chmod` can fail when the base image ends as a non-root user.
- **Stop conditions.** Stop and report only when: (a) a required fact is missing (ask the developer), (b) a build/boot stalls for 90 seconds or fails twice, (c) agent work exceeds 300 seconds with no progressing bootstrap running, or (d) verify passes (then finish REPORT and agent up). At a stop report `agentElapsed`, `bootstrapElapsed` from the last verify, files written, last command, one log tail and the gap. Do not stop a progressing bootstrap solely because total wall time passed 300 seconds.

## Developer question gate

Ask before authoring when any required fact is absent or ambiguous:

- build, start or migration command is not documented
- a required env var has no documented local default or placeholder
- dev auth, login, admin user, seed data or fixture contents are unknown
- an external service (payments, LLM, email, storage, OAuth) is needed by app flows and its local contract is unclear
- worker, cron or websocket behavior is not clear from the repo
- the repo is a monorepo and the target app is ambiguous
- Docker is not reachable, or a required base image cannot be pulled
- an existing `.replay` directory conflicts with the current setup

Use the question tool if the harness has one. Otherwise ask in one message using this shape:

```
Inspected <repo>. Found: <stack, services, env, migrations, routes>.
Blocked on these facts before I write the target:
1. <question> (default if you accept: <safe local default>)
2. ...
Reply with answers or say "use defaults" and I will author the target and run verify.
```

Ask only facts that cannot be found in the repo. List what you already found first. Do not ask about runtime choice: Docker Compose is the runtime. Local throwaway values are allowed only when repo docs already define the contract. Never invent credentials, fixtures or API behavior.

## Preflight (30 seconds)

1. Confirm the repo root contains the app. If a monorepo has several apps, pick from repo docs or ask.
2. Check Docker and Compose once with a short timeout:
   ```sh
   docker info --format '{{.ServerVersion}}'
   docker compose version
   ```
   If Docker is unreachable, ask the developer to start Docker Desktop/Engine and reply when ready. Do not poll for minutes.
3. Check for an existing `.replay/target.json` and `.replay/target/`. If present and valid, skip authoring and run the proof loop; fix only what fails.
4. Keep the target root at `<root>/.replay`, with authored files under `.replay/target/`. Add `.replay/.state/` to `.gitignore` when writing the target.

## Target layout

```
<root>/.replay/
  target.json              manifest
  target/
    compose.yaml         full-stack topology (compose mode is the default)
    Dockerfile.*         app, proxy and stub images when the repo has no Dockerfile
    proxy/               always-on reverse proxy and templates
    stubs/               local third-party boundaries (payments, LLM, mail, OAuth)
    mock/                mock backend serving fixture data for mock mode
    seed/                idempotent migration and seed assets
    REPORT.md            topology, services, timings, gaps, developer answers
  .state/target/           CLI runtime state (never edit)
```

## Manifest contract

- `version`: `1`
- `id`: `^[a-z0-9][a-z0-9-]{0,39}$`
- `name`: free text
- `build`: `{ "kind": "compose", "file": "rel" }` or `{ "kind": "dockerfile", "dockerfile": "rel", "context": "rel", "args"?: {}, "target"?: "stage" }` for a static frontend with no backend
- `entryPort`: container port the always-on proxy publishes on `127.0.0.1:${TARGET_ENTRY_PORT}`
- `health`: `{ "path"?: "/", "expectStatus"?: 200 }` polled on the entry URL
- `env`: base env for compose interpolation and container runtime
- `limits`: `buildTimeoutMs`, `readyTimeoutMs`, `stopTimeoutSec`, `cpus`, `memoryMb`, `pidsLimit`. Compose mode enforces timeouts only; repeat CPU, memory and pids limits on every service in `compose.yaml`.
- `modes`: array, 1 to 16 entries, exactly one `"default": true`. Each mode is `{ "id", "default"?, "profiles"?, "env"?, "description"? }`. `profiles` enable compose profiles. `env` overrides base env. Omitting `modes` gives one implicit `default` mode.
- `services`: inventory of every service and boundary, `{ "id", "role", "kind" }`. Roles: `frontend`, `backend`, `database`, `cache`, `queue`, `worker`, `storage`, `auth`, `websocket`, `stub`, `proxy`, `other`. Kinds: `real`, `emulator`, `mock`, `stub`. Use the compose service name as `id` where one exists.
- `gaps`: list of plain statements for behavior that is stubbed, missing or not reproducible locally.
- `observability`: optional `{ "telemetryDir"?, "eventsFile"?, "proxyAccessFile"? }` overriding the defaults `/replay/telemetry`, `events.jsonl` and `proxy-access.log`. Paths are validated; `runtime.jsonl` is reserved.

Example compose manifest with toggles:

```json
{
  "version": 1,
  "id": "shop",
  "name": "Shop full stack",
  "build": { "kind": "compose", "file": ".replay/target/compose.yaml" },
  "entryPort": 8080,
  "health": { "path": "/healthz", "expectStatus": 200 },
  "limits": { "readyTimeoutMs": 90000, "buildTimeoutMs": 900000 },
  "modes": [
    { "id": "full", "default": true, "profiles": ["full"], "env": { "API_UPSTREAM": "api:3000" }, "description": "real API, Postgres, Redis and workers" },
    { "id": "mock", "profiles": ["mock"], "env": { "API_UPSTREAM": "mock-api:3000" }, "description": "frontend with mock backend data" }
  ],
  "services": [
    { "id": "proxy", "role": "proxy", "kind": "real" },
    { "id": "web", "role": "frontend", "kind": "real" },
    { "id": "api", "role": "backend", "kind": "real" },
    { "id": "postgres", "role": "database", "kind": "real" },
    { "id": "redis", "role": "cache", "kind": "real" },
    { "id": "worker", "role": "worker", "kind": "real" },
    { "id": "mock-api", "role": "backend", "kind": "mock" },
    { "id": "stripe-stub", "role": "stub", "kind": "stub" }
  ],
  "gaps": ["Stripe test modes are stubbed for the payment intent endpoints"]
}
```

## Modes and toggles

- `full` is required and default. Run the real local stack: API, database, cache, queue, workers, storage, auth, migrations and deterministic seed. Use real open-source images for infrastructure. Stub only third-party services that cannot run locally.
- `mock` is required when the frontend calls a backend. Keep the real frontend and proxy on. Switch backend, database and workers off through profiles. Start a mock backend that serves contract-faithful fixture data for every flow the frontend exercises, including error paths. Every frontend flow must work in `mock` without the real backend.
- Add more modes only for a real toggle, for example `frontend` for a static UI with no API, or `readonly`. Every declared mode must pass `replay verify --mode <id>`.
- Compose wiring: services that run in every mode have no `profiles`; real backend services carry `profiles: ["full"]`; mock services carry `profiles: ["mock"]`. The always-on proxy owns the entry port and routes by mode env, for example `API_UPSTREAM=api:3000` in `full` and `API_UPSTREAM=mock-api:3000` in `mock`. The CLI passes manifest `env`, mode `env`, `TARGET_ENTRY_PORT` and `TARGET_INSTANCE` to compose interpolation.
- **Monoliths and single-service targets:** `mock` is required only when the UI and backend are separable and the frontend can run against a different backend (a static SPA calling an API). If the app is server-rendered or one process serves UI, API and embedded storage (Next.js server with API routes, Django templates, PocketBase, single-binary admin UI), declare one `full` default mode and record `mock mode not separable` in `gaps`. Do not invent a fake backend for a monolith.

## Observability

The runtime injects `REPLAY_TARGET_ID`, `REPLAY_INSTANCE`, `REPLAY_MODE`, `REPLAY_SERVICE` and `REPLAY_TELEMETRY_DIR`, and bind-mounts a per-instance host telemetry directory at `/replay/telemetry` (override paths with manifest `observability`). Do not redeclare these variables. `REPLAY_SERVICE` is the compose service name; in container mode it is `target`.

- Services append JSON Lines to `$REPLAY_TELEMETRY_DIR/events.jsonl`. One object per line, 16 KiB max, with `ts` (epoch ms or ISO time), `service`, `kind` (`state`, `log`, `span`, `metric`, `event`), optional `name`, `level`, `traceId`, `spanId`, `parentSpanId` and `data`. Emit state transitions, created ids, request outcomes and error details. Never log credentials or tokens.
- The entry proxy writes JSON access lines to `$REPLAY_TELEMETRY_DIR/proxy-access.log` with `ts`, `service: "proxy"`, `kind: "access"`, `request_id`, `method`, `uri`, `status`, `request_time`, `upstream` and `traceparent`. Use nginx `$request_id` or equivalent and forward `x-request-id` and `traceparent` upstream.
- The runtime owns `runtime.jsonl` (`up.start`, `up.ready`, `up.error`, `target.reset`, `target.down`). Services never write that file.
- Read evidence with `replay telemetry --root . --name <name> [--service s] [--kind k] [--since time] [--limit n] [--json]`. Reads are capped at the last 1,000,000 bytes of each file and 5,000 events; malformed lines are counted, not thrown. Starting or resetting an instance clears its telemetry; `down` keeps it.
- Verification must assert telemetry: expected lifecycle events, at least one service `state` event per verified flow, proxy access lines for entry requests, `malformedLines: 0`, and correlation ids where available.

## Verification profile

After a target passes, author an optional `.replay/target/verify.json` when the app has testable shell or claim surfaces. Never put credential values in it; reference environment variable names only.

```json
{
  "version": 1,
  "shell": {
    "enabled": true,
    "defaultService": "app",
    "allowedServices": ["app", "postgres"]
  },
  "roles": [
    {
      "id": "admin",
      "username_env": "VERIFY_ADMIN_USER",
      "password_env": "VERIFY_ADMIN_PASSWORD",
      "login": {
        "path": "/login",
        "username_selector": "input[name=username]",
        "password_selector": "input[name=password]",
        "submit_selector": "button[type=submit]",
        "success_path": "/dashboard"
      }
    }
  ],
  "reset": { "strategy": "fresh" },
  "flows": ["login", "create bookmark", "search", "logout"],
  "claims": [
    {
      "id": "shell-alive",
      "title": "Target shell responds inside the app service",
      "steps": [],
      "oracle": { "kind": "shell_exit_zero", "command": "true" }
    }
  ],
  "gaps": ["Stripe checkout uses a local stub"]
}
```

Use `allowedServices` from the manifest's compose service inventory. Keep claims deterministic and reference observable state, URLs, HTTP status, shell exit/stdout or browser detectors. A claim without a checkable oracle is not a claim. Add `"role": "<id>"` to authenticate with the role's login flow using server environment credentials before replay. Persistence claims can use `persists_after_reload`; idempotency/metamorphic claims can use `metamorphic_unchanged` with a shell command that should remain unchanged before and after scenario steps; mode parity claims can use `mode_parity` with a declared reference mode and JSON field; base-versus-head claims can use `differential_json` with a path, field and `same` or `different` relation when running with `--base`. Run `replay check --root . --json` to evaluate every claim and stored regression through the shared referee without a model or server; it exits `0` on pass, `1` on failure, `3` blocked and `4` inconclusive and writes `plan.json`, `report.json`, `coverage.json`, `scenario.json` and `states.json` under `.replay/.state/verify/checks/<id>/`. Then run a fresh `--kind bootstrap` verification when session artifacts or agent discovery are needed.

## Workflow

### 1. Bounded inventory (45 seconds)

Run one parallel batch for preflight plus top-level facts, and at most one targeted search batch. Read the repo's local deploy guide first: `README.md`, `AGENTS.md`, `CLAUDE.md`, `CONTRIBUTING.md`, `docs/`, existing Dockerfile/compose, package manifests, package-manager config, `.env.example`/`.env.*` and `package.json`/`Makefile`/`Procfile` scripts. Give the agent these shapes:

```sh
docker info --format '{{.ServerVersion}}'; docker compose version
ls -la; ls -la .replay 2>/dev/null; cat package.json pnpm-workspace.yaml .npmrc docker-compose.yml compose.yaml Dockerfile 2>/dev/null | head -400
rg -n --glob '!node_modules/**' --glob '!dist/**' --glob '!build/**' 'process\.env|import\.meta\.env|os\.environ|getenv|ENV\[' . | head -120
rg -n --glob '!node_modules/**' --glob '!dist/**' --glob '!build/**' 'postgres://|mysql://|mongodb|redis://|amqp://|kafka|s3://|SMTP|DATABASE_URL|REDIS_URL|AUTH|OIDC|JWT' . | head -120
rg -n --glob '!node_modules/**' --glob '!dist/**' --glob '!build/**' 'fetch\(|axios\.|http\.Client|requests\.|stripe|openai|anthropic|twilio|sendgrid|https://' . | head -120
```

Read only the top-level docs, manifests, env examples, existing Dockerfile/compose and at most 2 route/config files those searches point to. Never inspect files outside the target repo except `replay --help`. Stop at 45 seconds and start writing files; do not read framework source (`core/`, `apis/`, `cmd/`, `src/` internals) to find health routes or hooks.

Produce a short **stack map**: every process the app starts in production (frontend, API, workers, cron, websocket), every listening port, every required env var (build-time vs runtime), every datastore/queue/storage/auth dependency, migrations and seed commands, external SaaS boundaries, the real health route, package-manager policy settings, and whether mock mode is separable. Stop when the map is complete; do not read every source file.

### 2. Plan and developer questions (before authoring)

Emit a short plan, then either ask the developer or proceed immediately if nothing is missing:

```
Target plan
- Stack: <runtime/framework, processes, ports>
- Full mode: <real services + datastore + migrations/seed>
- Mock mode: <frontend + mock backend fixture flows>
- Stubs and gaps: <external boundaries and what is not reproduced>
- Files: <manifest, compose, Dockerfiles, proxy, mock, seed, stubs>
- Proof: replay build, verify full, verify mock, mode toggle, telemetry
- Open questions: <only missing facts; use the developer question gate>
```

If there are open questions, stop here and ask them in one batch. After the developer answers, continue without re-inventorying.

### 3. Author in one pass

Start from `references/stack-pattern.md`. Copy its structure, then adapt service names, upstreams, health routes, env values and fixture contents to the repo. Do not diverge from the structure without a repo-specific reason.

- `compose.yaml`: named volumes only for mutable data; no host bind mounts for code or data (copy config, mock and stub files into images). Named volumes for datastores; `depends_on` with `condition: service_healthy` for stateful services and `service_completed_successfully` for migrations; explicit `cpus`, `mem_limit` and `pids_limit` on every service; healthchecks for every stateful service and every long-running app service. Only the proxy publishes a host port, bound to `127.0.0.1:${TARGET_ENTRY_PORT}:<port>`. **Profile-safe dependencies:** a service with no profile (the always-on proxy and any always-on frontend) must never `depends_on` a service that has a profile, and services in different profiles must not depend on each other; Compose rejects the project when the inactive profile is omitted. Rely on the health poll across modes and validate config twice: with no profile and with each declared mode's profile list plus manifest/mode env.
- Migrations and seeds: an idempotent one-shot service under the `full` profile, gated on datastore health. The API waits for it to complete successfully. Deterministic fixture data; keep seed data small.
- App images: multi-stage production builds, no dev servers, copy workspace manifests and lockfile before source for layer caching, run build once and reuse the image for API/worker/migrate where possible. Strip slow package-manager compliance checks in the disposable Dockerfile before install. Add `.replay/target/Dockerfile.<name>.dockerignore` (or root `.dockerignore` if the repo has none) excluding `.git`, `node_modules`, build outputs, `.replay/.state` and everything under `.replay/target` except files explicitly copied; keep the build context small so verify/reset hit the image cache. Reuse existing repo Dockerfile stages and pinned base images. If choosing an image, pin the tag or digest once. Do not block on a separate `docker pull`; build pulls in one call.
- Proxy: nginx or caddy image built from `.replay/target`, serving the frontend and routing API, auth and websocket paths by mode upstream env. Use a runtime resolver and variable upstream so startup does not depend on DNS of a service that is still starting. `/healthz` must hit the active upstream's real health route (dependency-aware), not return a static 200. Preserve the browser Host header including the loopback port (`proxy_set_header Host $http_host;`, not `$host`) and forward `X-Forwarded-Host`/`X-Forwarded-Proto`; `$host` strips the port and breaks Django CSRF and other origin checks on login POSTs. Write JSON access logs to `$REPLAY_TELEMETRY_DIR/proxy-access.log` (default `/replay/telemetry/proxy-access.log`) and propagate `x-request-id` and `traceparent`.
- Mock backend: a small server built from `.replay/target/mock`, implementing the frontend's real API contract from fixtures. Derive fixtures from schema, OpenAPI, route handlers or UI calls. Cover every flow the UI uses (list, detail, create, update, delete) plus at least one error response, with an in-memory store seeded from fixtures so stateful rounds work. Add `/healthz` that proves the mock fixture set is loaded. Emit `state` events for fixture id, mode and backend markers.
- Stubs: one small image per external boundary, with env overrides pointing the app at it. If a URL is hardcoded in the frontend, route it through the proxy or same-origin path and record the mechanism. Never invent third-party behavior that the repo does not specify; ask and record a gap.
- App services: do not rewrite app mains or add framework hooks for the first target. Emit readiness/exit `state` events from a tiny entrypoint wrapper, rely on the proxy access log for request outcomes, and use existing app stdout logs. Record an app-level event gap in `gaps` and `REPORT.md`. Only add an in-app event when the repo already has a documented logger/event hook and it is a one-file edit; never read framework internals to wire it.
- Declare `modes`, `services` and `gaps` in `.replay/target.json`. Every compose service, stub and mock appears in `services` with the correct role and kind. Gaps state what is stubbed or not reproduced.

### 4. Prove every mode, then leave one instance up

- Build once with a bounded foreground call before verify: `replay build --root .` or `docker build` on the app Dockerfile. Use the progress-aware waiting rule: keep waiting while the build advances, stop only on a 90-second no-output stall or manifest timeout, and never start another verify while the current build is running.
- Run `replay verify --root . --mode full` and, only when declared and separable, `--mode mock`, until each prints PASS with `cleanedUp=true`. For a monolith with one mode, verify that single mode only.
- Probe a mode-distinguishing endpoint, not just `/`. `full`: write through the API, read it back, check persistence in the datastore. `mock`: assert mock fixture markers and that the real backend is absent. Run a CLI or container smoke check with `replay exec --root . --name <name> --service <svc> -- <cmd>` (omit `--service` for container mode).
- `replay telemetry --root . --name <name> --json` must show `up.start` and `up.ready`, access lines for the requests and `malformedLines: 0`; service `state` readiness events where an entrypoint wrapper emits them. Record app-level state-event gaps instead of reading framework source. Events survive `down` for post-mortem checks.
- When two modes exist, toggle proof once: `replay up --root . --name a1 --mode full`, then `up --name a1 --mode mock` on the same entry URL; confirm it serves mock data. Run two names concurrently on distinct ports, probe both, then `replay down --root . --all`. Confirm `status` is empty. Batch these checks; skip optional concurrency if agent budget is spent and report it as unverified.
- Write `.replay/target/REPORT.md`: topology, services table, modes and what each toggles, measured `buildMs`, `readyMs`, `resetMs`, parallel proof, gaps, package-manager overrides, and developer answers/decisions. This is the artifact a future turn reads before scrapping and rebuilding.
- Leave one persistent instance up for the agent QA run with `replay up --root . --name agent --no-build --json` (add `--mode full` when declared), then report its `entryUrl` and mode. Do not call `down` or `reset` on `agent` unless the user asks or the task is finished.

## Rules

- Docker is the runtime for now. Do not add or depend on another runtime flag.
- No outbound network at runtime. Point every external URL at a local stub through env or the proxy. If an app hardcodes a hostname, intercept it or record a gap.
- Telemetry is evidence, not a secret store or a firehose. Never write credentials, tokens or personal data. Bound event rates and payloads under 16 KiB per line. `runtime.jsonl` is runtime-owned.
- Local throwaway credentials only. Never commit secrets; generate per-target values or use documented local defaults. `manifest.env` is interpolation and runtime config, not a secret store.
- Keep state in named volumes so `down -v` removes it. No host bind mounts for runtime code or data.
- `reset` recreates the instance fresh on the same port and mode. Compose reset runs `compose up --build` again, so keep builds cached.
- `up` builds and compares the built image ID with the running instance; changed source replaces the instance. A changed mode tears the old instance down first.
- Always pass a unique `--name` when another agent or session may run in the same repo; `up` replaces an instance with the same name. `verify` picks its own unique name.
- Do not weaken health checks. Probe a route that reflects the real app and its required upstreams.
- Compose targets must publish only `127.0.0.1:${TARGET_ENTRY_PORT}:<port>`. Never hardcode a host port.
- Add `.replay/.state/` to the repo's `.gitignore`. Keep one `.replay/target.json` per repo root; for monorepos pick the app the target serves and record other apps in `gaps`. Leave pre-existing unrelated `.replay` files alone.
- If Docker is unreachable, report it. Never fake a target or a passing verify.

## Failure triage

- Docker unreachable or image pull fails: report the exact command and error, ask the developer to fix Docker or provide a local mirror/image. Do not retry more than once.
- Build hangs on package-manager metadata or policy checks: remove `minimumReleaseAge*`/trust-policy/audit checks inside the disposable Dockerfile, set `CI=true`, use `--frozen-lockfile --trust-lockfile --prefer-offline` and retry once. Never treat a progressing build as stalled; stop only on 90 seconds with no output/state change or the manifest timeout.
- Build fails: run `replay build --root .` and read the stage output. Check `.dockerignore`, manifest-first copy paths, build context relative to `compose.yaml` and missing system packages in slim images.
- Compose up fails: run `docker compose -f .replay/target/compose.yaml config --quiet`; check profile names against `modes[].profiles`, unresolved `${VAR}` and port conflicts.
- Health fails: `replay logs --root . --name <name> [--service <svc>]`. Check datastore health, migration order, proxy upstream DNS and resolver, missing env, OOM against memory limits and whether the app binds `0.0.0.0` not `127.0.0.1` inside its container.
- Mode serves wrong data: check the proxy upstream env for that mode and confirm the profile starts the intended service (`status`, `logs --service mock-api`).
- `verify` exits non-zero or `cleanedUp=false`: treat as failure, inspect the JSON report and remove leftovers before continuing.
- Telemetry empty or missing events: check `$REPLAY_TELEMETRY_DIR` env inside the container with `exec`, confirm the host telemetry dir was mounted and the container user can write it, and confirm file names match manifest `observability.eventsFile` and `proxyAccessFile`. `replay telemetry --json` lists which files were read.
