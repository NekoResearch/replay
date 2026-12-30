# Replay architecture

Replay verifies an application by running it in a disposable environment and driving it with an agent. The repository contains two layers:

- `replay` builds, starts, resets and destroys a **target**: a full-stack deployment of the application behind one loopback URL.
- The Replay web app registers targets, runs an agent against one in a real browser, and records the run as a session with findings and evidence.

The web app can run in two target modes. Ad-hoc exploration accepts a running URL and uses no target lifecycle. Fresh verification (`bootstrap`, `commit` or `pr`) calls the target runtime in process to build the requested revision once and allocate a disposable target instance per direction. Target state still lives under the target root; the web app does not share session state with the target process.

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
- `up` converges an instance to the requested mode and revision. It starts the container or Compose project, maps a free loopback port to the target entry port, and polls the health path until it receives the expected status.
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

The HTTP API is the complete orchestration surface. External coding agents and clients can perform every session operation plus target CRUD, profile and regression reads/writes, plan preview, artifact manifests and target runtime build/up/down/reset/verify/exec/logs/telemetry on the server host, without the Web UI or local Docker. The Web UI and `replay` session commands are thin clients over the same API. Setting `REPLAY_API_TOKEN` requires `Authorization: Bearer <token>` on every `/api/*` route; the token is compared by hash with a timing-safe check and never exposed. The Web UI and external coding agents are both clients of the same HTTP/session contract. Trigger choice changes how a request is constructed and iterated, not which backend agent loop, drivers, planner or referee runs. Web UI requests can attach a source `targetRoot`/`repoRoot` and the same verification request fields as the CLI, so backend source context and verification behavior remain consistent across triggers. The verifier planner, not hard-coded UI or manager constants, decides how many directions to run and partitions selected claims and regression scenarios across them using host capacity.

The server owns four stores:

- **Targets**: named URLs in `data/web-targets.json`. A target record is a name, URL and optional description. It points to a running deployment. It does not start Docker containers by itself.
- **Settings**: provider API keys and the selected default model in `data/web-settings.json`. Files are written with mode `0600`. The HTTP API never returns raw keys; it returns key source and configuration state.
- **Sessions**: run records under `data/web-sessions/<session-id>/`, including metadata, events, screenshots and optional video, trace and target telemetry artifacts.
- **Model cache**: the latest provider model lists and pricing in `data/web-models-cache.json`.

### Model catalog and providers

`src/server/providers.ts` defines the supported providers: OpenAI, Anthropic, Google, OpenCode, OpenRouter and Z.AI. Each provider has a default model and a short static fallback list. When a provider key exists, the server fetches the live model list, with a bounded response size and timeout, and caches the result for five minutes. A provider key can come from the settings file or from an environment variable. Settings take precedence.

Models use the string form `provider/model`, with an optional `#variant` suffix. The catalog resolves the selected model to a provider and constructs a Vercel AI SDK `LanguageModel` in the same process. Web runs do not require OpenCode or another external agent runtime. The HTTP API and the `replay` CLI are the integration surface for external coding agents.

### A session run

When a client starts a session, the server:

1. Validates the instruction, target reference, URL, model, direction count, recording mode and optional `verification` request. A verification request can select the browser engine, shell availability, target mode, Git revision and fresh-target isolation.
2. Resolves the target URL from the target store when `targetId` is present. For fresh verification, it resolves the target manifest and checks that the requested Git revision is the revision checked out at the target root.
3. Resolves the model from the requested model or the configured default, and checks that its provider has a key.
4. Resolves discovery arms (black-box, white-box or both; defaults by verification kind) and, for white-box discovery with changed files and no profile claims, runs a bounded model-backed risk planner over the branch diff and repository excerpts. Runs the verification planner with profile, kind, source context, regressions, risk directions, arms and host capacity (active-session limit, fresh-target limit and `REPLAY_PLANNER_MAX_DIRECTIONS`) to produce planned directions and assign each selected claim/regression to exactly one direction. `directions: "auto"` (default) uses the planner count; an explicit number overrides it up to the bounded maximum of 12. It writes one session per planned direction in the same group; directions beyond active capacity wait in a bounded FIFO queue and drain as sessions finish. Black-box sessions are stored and prompted without source context or `read_file`; white-box sessions receive the branch/diff, scoped direction hypotheses and per-direction source/shell/browser budgets. Each direction writes `directions.json`.
5. For fresh verification, acquires a bounded fresh-target slot, builds the revision once per target root and revision, boots a dedicated target instance, verifies the instance revision, image identity and mode, and writes a `targetBinding` to the session. Each direction gets its own instance, port and volumes. The slot and instance are released on completion, error or stop.
6. Creates a driver set for the session: a Playwright browser driver (Chromium by default, engine recorded in its descriptor) plus an optional shell driver when `.replay/target/verify.json` enables it. The default `target-exec` shell runs only inside an allow-listed target service through `captureInTarget`; the alternate `remote-http` shell sends the same allow-listed bounded command to `REPLAY_REMOTE_RUNNER_URL` and validates a strict bounded response. Both implement `ShellCapability` with bounded command length, timeout and output.
7. Launches the browser, emits a `driver` descriptor event and captures the initial snapshot and screenshot.
8. In discovery sessions (no profile claims), builds a deterministic prepass from the initial snapshot and the oracle template library before the model runs. The model must submit a bounded 1 to 5 check `discovery_plan` through `submit_discovery_plan` before browser or shell tools unlock. Tool output carries loop warnings after repeated states and a finish-reserve warning for the last two actions, and snapshot or detector candidates whose oracle does not match the current observation are rejected immediately with feedback.
9. Calls the AI SDK `generateText` loop with browser tools, optional `shell`, read-only `read_file`, discovery plan submission, `propose_finding` and `finish`. Browser and shell actions are recorded as a bounded scenario of up to 80 typed steps. Shell calls have separate counters and persist across checkpoints.
10. Emits `step`, `shell`, `log`, `discovery_plan`, `finding_candidate`, `finding_candidate_rejected`, `scenario_overflow`, assistant, usage and status events to `events.jsonl` and Server-Sent Events.
11. Saves checkpoints after tool actions and model steps, including shell counters, scenario steps, discovery plan, stuck count, candidate findings and budget exhaustion flags.
12. Runs the referee after the agent finishes. The referee evaluates the required claims assigned to that direction from `.replay/target/verify.json`, adds always-on detector candidates, and replays each candidate scenario from fresh target state up to two times using deterministic typed oracles. It hashes linked evidence, writes `scenario.json` and the discovery artifacts, and derives the final verdict. The acting agent's `finish` status, summary and findings are advisory and quarantined.
13. Closes drivers, collects telemetry and target cleanup, then writes the final session record.

A session can be `queued`, `running`, `completed`, `failed` or `stopped`. Its derived verdict is `passed`, `failed`, `blocked` or `inconclusive`; `unknown` remains for legacy records. `passed` requires at least one required check (claim or stored regression), every required claim passed, every stored regression no longer reproduced, all detectors clean, coverage met, no quarantined findings and no exhausted budget. A finding records severity, title, steps, expected and actual behavior plus reproduction state and hashed evidence. Quarantined candidates are retained separately and never become confirmed findings. The model-free `replay check` command runs claims and regressions through the same referee and artifact writers with an empty agent scenario; a regressions-only check can pass when every stored defect stays fixed.

### Verification profile and oracles

`.replay/target/verify.json` is optional and versioned. It contains no secret values. `shell` declares whether target shell is enabled, its default service and up to 16 allowed services. `roles` declares environment-variable credential references and an optional bounded login flow. `claims` declares up to 200 deterministic checks. Each claim has an id, title, required flag, optional role, optional ordered scenario steps and a typed oracle.

Phase 0 oracles cover visible page text presence or absence, URL text presence or absence, browser detector occurrences, target-relative HTTP status, shell exit zero and shell stdout contains or absent. Candidate findings are proposals until the referee replays their scenario from fresh state and the oracle matches. Unreproduced or blocked candidates stay quarantined with evidence.

### Branch verification context

A target can store an absolute `repoRoot` pointing at its Git worktree, or a request can pass `targetRoot` (for example a PR worktree). When a run starts, the server resolves the current branch, detects a base branch (`master`, `main` or `origin/HEAD`), computes the merge base and captures the bounded diff, changed files and dirty state from the merge base to the working tree. Only white-box direction sessions receive this source context; black-box sessions strip it from the session record and prompt. The selected arm and direction are shown on the session page.

For commit or PR verification, the requested revision must resolve to the commit checked out at the target root; otherwise the run is rejected before launch. Fresh target sessions record the resolved revision, mode, image id and instance in `targetBinding`, so a session cannot silently verify a stale deployment. A read-only `read_file` tool lets a white-box agent inspect up to 12 bounded slices of repository files (further capped by its direction budget); black-box sessions have no `read_file` tool. It rejects path escapes, symlinks outside the repository, `.git` files, binary files and oversized files. Source reads do not consume browser actions and are recorded in the session timeline. Core arm policy, direction schema/validation/ranking, browser snapshot and discovery prepass live under `src/core/` and are shared by planner, manager, agent and tests.

The design limits, fault model and napkin math are in [design/branch-verification.md](design/branch-verification.md) and [design/verifier-v2.md](design/verifier-v2.md).

### Browser isolation and evidence

The server owns one shared Playwright browser process per engine. Each session gets its own browser context and page, so cookies and storage do not leak through the browser. Fresh verification also isolates application state by running each direction on its own target instance. Ad-hoc exploration against a shared URL does not isolate application state.

The browser context blocks requests to origins other than the target origin. Navigation is restricted to the same origin. Console messages, page errors, failed network requests and HTTP 5xx responses feed always-on detectors. Shell execution uses `captureInTarget` inside an allow-listed target service; it never runs on the host. Missing profile, disallowed service, invalid command, timeout and output overflow are bounded and reported without host execution.

Full recording mode captures screenshots per step, a Playwright trace and a WebM video. Fast recording mode skips trace and video encoding while keeping screenshots, snapshots and logs. The UI shows target binding, driver descriptors, run timeline, shell steps, screenshots, step details, logs, trace, video, referee claim coverage, candidate reproduction, finding evidence links and `scenario.json`. The `compare` page loads sessions that share a group id.

The server validates JSON bodies and path inputs at the HTTP boundary. Session and artifact paths are confined to the session store. List sizes, body sizes, event reads, screenshots, snapshots, model responses, shell output, scenario steps, claims, evidence links and tool outputs all have explicit bounds. Agent run time is bounded by `REPLAY_WEB_RUN_TIMEOUT_MS`; referee time is bounded to five minutes; concurrent fresh targets are bounded by `REPLAY_FRESH_TARGETS_MAX` (default 4, range 1 to 8).

## Current boundaries

Replay is local-first and single-user. The web server has no authentication or authorization, and the settings file stores provider keys in plaintext with mode `0600`. Bind the server to a trusted interface only.

The web app supports fresh commit verification from the target root's checked-out revision; it rejects a revision that is not checked out instead of creating a worktree. Confirmed exploratory findings are stored in a bounded local regression pack and replayed on later commit and PR runs; only deterministic 2-of-2 reproductions enter the pack. Oracle claims cover persistence after reload, restrained shell-observed metamorphic invariants, reference-mode parity and base-versus-head JSON differentials, alongside UI, HTTP JSON and shell checks. Differential claims archive the declared base commit into a temporary root, build and start a bounded base instance, compare fields and remove the base instance and temporary files before finalization. Claims can declare a profile role; the referee authenticates that role from fresh state using environment credentials without exposing values in events or artifacts. Fresh multi-mode targets start bounded reference-mode probe instances and remove them before session finalization. Scenario replay supports fresh reset, bounded endpoint reset and Dockerfile container snapshot reset, and confirmed multi-step findings are shrunk. Sessions can export the regression pack as Playwright and pytest artifacts. Browser windows can be paused or resumed between actions through the API/CLI/UI, and while paused a human can run one audited browser action through a serialized browser command queue. Profile fault rules and named ordered fault plans inject bounded status, delay or abort faults with audit logs; exhausted rules fall through to the next matching plan step. Optional `proxy_faults` start a bounded loopback HTTP proxy in front of the target for browser and HTTP-oracle traffic, audit injected rule ids, forward after rule counts expire and close the listener on session finalization or error. Playwright Chromium is the default engine; WebKit is supported through the same `BrowserDriver` contract when installed. Target shell and HTTP remote-runner shell both satisfy the same bounded `ShellCapability` contract. Fresh verification can use the optional `REPLAY_TARGET_RUNNER_URL` lifecycle adapter, which provisions bounded remote instances under the same fresh-target pool cap, validates revision/mode bindings and deletes instances idempotently on release or failure. The verifier does not yet support image/screenshot differentials, flake promotion beyond two attempts, device matrices or free-form live browser takeover. Firefox/WebKit installation and CI distribution vary by host.

The web app still supports ad-hoc URL exploration without a target lifecycle; such sessions report `inconclusive` unless deterministic checks prove otherwise. Target image garbage collection and multi-runtime adapters remain future work.

See [Technical reference](technical-reference.md) for exact commands, fields, endpoints and limits.
