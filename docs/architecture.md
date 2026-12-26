# Replay architecture

Replay verifies an application by running it in a disposable environment and driving it with an agent. The repository contains two layers:

- `replay` builds, starts, resets and destroys a **target**: a full-stack deployment of the application behind one loopback URL.
- The Replay web app registers targets, runs an agent against one in a real browser, and records the run as a session with findings and evidence.

The target and the web app share no process state. The target exposes an HTTP URL. The web app accepts that URL as a named target and starts browser sessions against it.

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

The server owns four stores:

- **Targets**: named URLs in `data/web-targets.json`. A target record is a name, URL and optional description. It points to a running deployment. It does not start Docker containers by itself.
- **Settings**: provider API keys and the selected default model in `data/web-settings.json`. Files are written with mode `0600`. The HTTP API never returns raw keys; it returns key source and configuration state.
- **Sessions**: run records under `data/web-sessions/<session-id>/`, including metadata, events, screenshots and optional video, trace and target telemetry artifacts.
- **Model cache**: the latest provider model lists and pricing in `data/web-models-cache.json`.

### Model catalog and providers

`src/server/providers.ts` defines the supported providers: OpenAI, Anthropic, Google, OpenRouter and Z.AI. Each provider has a default model and a short static fallback list. When a provider key exists, the server fetches the live model list, with a bounded response size and timeout, and caches the result for five minutes. A provider key can come from the settings file or from an environment variable. Settings take precedence.

Models use the string form `provider/model`, with an optional `#variant` suffix. The catalog resolves the selected model to a provider and constructs a Vercel AI SDK `LanguageModel` in the same process. Web runs do not require OpenCode or another external agent runtime. The HTTP API and the `replay` CLI are the integration surface for external coding agents.

### A session run

When a client starts a session, the server:

1. Validates the instruction, target reference, URL, model, direction count and recording mode.
2. Resolves the target URL from the target store when `targetId` is present.
3. Resolves the model from the requested model or the configured default, and checks that its provider has a key.
4. Checks the active-session limit. If there is capacity, it creates one session for each requested direction. A direction adds a short exploration lens to the instruction and runs as a separate session in the same group.
5. Launches a Chromium context through `BrowserDriver` and captures the initial page snapshot and screenshot.
6. Calls the AI SDK `generateText` loop with browser tools. The model reads a compact snapshot of the page, choosing an element by its `data-replay-ref` reference, and calls one tool per action: `snapshot`, `click`, `type`, `press`, `navigate`, `scroll`, `back` or `finish`.
7. Emits each step, console, network, page-error and assistant event to `events.jsonl` and streams it over Server-Sent Events.
8. Saves an agent checkpoint after each model step to `agent-state.json`. A server restart recovers unfinished sessions up to the recovery and concurrency limits.
9. Finalizes the session when the agent calls `finish`. The result has a verdict, summary and findings. The browser driver closes the context and writes `video.webm` and `trace.zip` in full recording mode. The server optionally reads target telemetry for the attached target instance.

A session can be `queued`, `running`, `completed`, `failed` or `stopped`. Its verdict is `passed`, `failed`, `blocked` or `unknown`. A finding records severity, title, steps, expected behavior and actual behavior. The session also records token and cost usage when the provider reports it.

### Branch verification context

A target can store an absolute `repoRoot` pointing at its Git worktree. When a run starts against that target, the server resolves the current branch, detects a base branch (`master`, `main` or `origin/HEAD`), computes the merge base and captures the bounded diff, changed files and dirty state from the merge base to the working tree. The context is attached to every direction session in the run and shown on the session page.

The default instruction is only `Verify the invariants for the feature branch.` The agent prompt includes the branch diff, tells the agent to derive invariants for the changed flows and requires browser evidence before reporting a finding. A read-only `read_file` tool lets the agent inspect up to 12 bounded slices of repository files; it rejects path escapes, symlinks outside the repository, `.git` files, binary files and oversized files. Source reads do not consume browser actions and are recorded in the session timeline. The invariants and their proof are model-driven; the server does not execute tests from the diff.

The design limits, fault model and napkin math are in [design/branch-verification.md](design/branch-verification.md).

### Browser isolation and evidence

The server owns one shared Chromium process per process lifetime. Each session gets its own browser context and page, so cookies and storage do not leak between sessions. The browser context blocks requests to origins other than the target origin. Navigation is restricted to the same origin. Console messages, page errors, failed network requests and HTTP error responses are emitted as log events. The agent also has a bounded read-only `read_file` tool for the target's repository branch; it never executes commands or writes files.

Full recording mode captures screenshots per step, a Playwright trace and a WebM video. Fast recording mode skips trace and video encoding while keeping screenshots, snapshots and logs. The UI shows the run timeline, screenshots, step details, page snapshots, logs, trace marks, video and findings. The `compare` page loads sessions that share a group id.

The server validates JSON bodies and path inputs at the HTTP boundary. Session and artifact paths are confined to the session store. List sizes, body sizes, event reads, screenshots, snapshots, model responses and tool outputs all have explicit bounds. Agent run time is bounded by `REPLAY_WEB_RUN_TIMEOUT_MS`.

## Current boundaries

Replay is local-first and single-user. The web server has no authentication or authorization, and the settings file stores provider keys in plaintext with mode `0600`. Bind the server to a trusted interface only.

The web app registers target URLs; it does not build or boot targets. Target building and lifecycle stay in the target commands of `replay` and the `replay-target` skill. Compose resource limits remain the Compose file's responsibility.

A completed session records what the agent observed. It is not yet a deterministic scenario artifact that can be replayed without a model. The current version reads a branch diff and source slices through the agent, but it does not automatically check out or rebuild a target for a branch, run a deterministic diff-review gate, inject faults, test a multi-device matrix or run a host-wide admission controller or image garbage collector.

See [Technical reference](technical-reference.md) for exact commands, fields, endpoints and limits.
