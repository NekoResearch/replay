# Verifier v2: architecture, diagnosis and plan

Status: design and implementation record, 2026-12-27. Phases 0, 1 and 2 are
implemented locally. The accepted decisions and invariant catalog are in
`workingdocs/VERIFIER_V2_DECISIONS.md`; final local verification evidence is in
`workingdocs/VERIFIER_V2_READINESS.md`.

## 1. Problem

Replay's main job is to replace hand QA: given a bootstrapped app target, a
commit, or a PR branch, the verifier must explore the real application across
UI, backend and data, find the bugs a careful human tester would find, prove
each finding with reproducible evidence, and say honestly what it did not
verify. It must work for any app, not only browser-only apps, and the driver
layer must let us replace the browser engine or the shell backend later without
rewriting the verifier.

Two entry paths matter:

1. **Bootstrap / new project**: onboard a repo once into a hermetic disposable
   target (already mostly handled by the `replay-target` skill and target
   runtime), then produce a verification plan and run a thorough baseline
   verification of the app.
2. **Commit / PR branch**: verify the app built from a specific revision and
   branch, with fresh isolated state per direction, focused on the branch diff,
   changed flows, existing claims and previous regression scenarios.

The current verifier is a good browser-agent proof of concept. It is not yet a
verifier with isolated state, backend access, independent truth or reproducible
findings.

## 2. Current architecture (as-is)

### 2.1 There are two verification loops, and they do not share state

| Loop | Code | What it actually proves |
| --- | --- | --- |
| Target lifecycle `replay verify` | `src/verify.ts`, `src/target.ts`, `src/cli.ts` | Build image, boot unique `verify` instance, HTTP health probe, reset, probe again, destroy, cleanup. Returns `buildMs`, `readyMs`, `resetMs`, `downMs`, `firstProbe`, `resetProbe`, `cleanedUp`. It tests **environment readiness**, not app behavior. |
| Web browser verifier | `src/server/manager.ts`, `agent.ts`, `browser.ts`, `source.ts`, `server.ts`, `web/` | Starts named-target browser sessions through the web app/CLI, runs a model tool loop, records steps/screenshots/video/trace/logs, returns model-authored findings and verdict. It does **not** build, boot, reset or version-bind the target. |

The target runtime and the web app share no process state by design. The web
app accepts a running URL (`targetId` points to `data/web-targets.json`); the
target runtime is controlled by the separate CLI. `replay verify` and
`POST /api/sessions` are currently unrelated.

### 2.2 Web verifier request and execution path

- `POST /api/sessions` (`src/server/manager.ts:start`) validates instruction
  1–4,000 chars, maxSteps 1–60 (default 40), directions 1–4, model, recording
  mode and target reference; checks active-session capacity (default 5, max 12)
  and Chromium availability; collects `SourceContext` once from `repoRoot`
  (branch, revision, base branch, merge-base diff, changed files, dirty flag);
  creates one `SessionRecord` per direction with a lens
  (`Primary flows`, `Edge cases`, `Navigation and stubs`, `State and
  reliability`); starts every session asynchronously in the same process.
- Each session gets a new `BrowserDriver` (`src/server/browser.ts`), a concrete
  Playwright Chromium driver. `launch()` creates one browser context (1440×900),
  optional recording (webm video + trace zip), injects a custom cursor overlay,
  blocks all requests whose origin differs from the target origin, navigates to
  the same `targetUrl`, and captures the initial snapshot.
- `snapshot` runs a bounded DOM script: interactive elements from a fixed
  selector list, max 90 elements, refs `e1..e90`, role/label/detail, visible
  text ≤5,000 chars, snapshot ≤12,000 chars. The seven browser tools are
  `snapshot`, `click`, `type`, `press`, `navigate` (same-origin/relative only),
  `scroll`, `back` (`BROWSER_TOOLS` in `src/server/agent.ts`). `read_file`
  allows 12 bounded source slices (240 lines/12k chars each) from the attached
  repo. `finish` accepts `passed|failed|blocked`, a summary, and up to 30
  findings `{title, severity, steps, expected, actual}`.
- The agent uses one model tool call at a time (`toolCallConcurrency: 1`),
  max two model retries, a default 15-minute run timeout (max 60 minutes via
  `REPLAY_WEB_RUN_TIMEOUT_MS`), checkpoints every step
  (`agent-state.json`, ≤200 messages/1.2M chars) and resumes after restart up to
  the active-session cap.
- Browser logs: console messages/errors, page errors, failed navigation/HTTP
  responses, blocked external requests. Each action saves a screenshot
  (`steps/NNNN.png`) and emits a `step` event; full recording adds `video.webm`
  and `trace.zip`. Findings do not reference these artifacts; they are prose
  against the whole session.
- A run group (directions > 1) gets a `groupId`; the compare UI lists sessions
  in that group. The four directions run **in parallel against the same target
  URL** with separate browser contexts only.
- After the model calls `finish`, the session verdict is the model's reported
  status. No referee, no fresh-state reproduction, no deterministic assertion
  layer checks it.

### 2.3 Target runtime facilities we can reuse

- `upTarget`/`buildTarget`/`resetTarget`/`downTarget` in `src/target.ts`:
  Dockerfile and Compose targets, free loopback port mapping, image/revision
  fingerprints, per-instance/per-build locks, health timeouts, cleanup.
- `resetTarget` destroys the instance (`docker rm -fv` / `compose down -v`
  including volumes) and recreates it from the built image on the same port and
  mode. That is a true fresh state for the stack; cost is a full boot.
- `execInTarget` already exists for `replay exec` but uses `runInherit` and
  returns only the exit code, streaming output directly to the CLI. There is no
  bounded capture API usable as a tool result.
- Telemetry contract (`runtime.jsonl`, `events.jsonl`, `proxy-access.log`) and
  `replay telemetry` can be read after a run via `targetRoot`/`targetInstance`.
  The web manager currently tries to collect telemetry at finalize time only.

## 3. Diagnosis: what is missing for a state-of-the-art verifier

| # | Gap | Evidence in current code | Consequence | Priority |
| --- | --- | --- | --- | --- |
| 1 | Concrete browser coupling | `agent.ts` imports `BrowserDriver`; tools are hardcoded Playwright browser tools; `manager.ts` news a `BrowserDriver`; health checks only Chromium | Cannot swap browser engine/provider or add a shell/other driver without touching the agent loop | P0 |
| 2 | No shell / backend / DB capability | Only browser tools + read-only `read_file`; no target exec tool; `execInTarget` does not capture stdout/stderr | Cannot test APIs directly, DB rows, migrations, jobs, CLI, data invariants; only what is visible in the browser | P0 |
| 3 | Shared mutable app state | Four directions launch separate browser contexts against the same URL; no reset per direction; target lifecycle is not connected to session start | Parallel explorers interfere through shared DB/cache/session state; results are not trustworthy or reproducible | P0 |
| 4 | No target lifecycle or revision binding | Web app only accepts a URL; `source` comes from `repoRoot`; no check that the running target was built from `revision` (image ID/revision recorded but not compared); no fresh target per branch/PR | A "branch verification" can silently run against a stale target; PR/new-commit flow is manual and error-prone | P0 |
| 5 | Model self-grades | `finish` status becomes the session verdict; findings are prose only; no referee, no independent fresh-state check | A plausible model can mark broken behavior `passed`, or report a hallucinated finding; no separation of observer and judge | P0 |
| 6 | No claims or oracle pack | Prompt asks the model to derive invariants; there is no persisted claim list, assertion language or always-on detectors beyond logs; HTTP 4xx/5xx and console errors are recorded but do not determine verdict | Findings depend on the model remembering to care; silent wrong behavior and backend/database bugs are missed; coverage is not measurable | P0/P1 |
| 7 | No state graph, coverage or exploration memory | Each direction is one linear tool chat with a fixed step cap; no state abstraction/dedup, no frontier, no coverage report; no shared corpus between directions; raw snapshot context each turn | Redundant clicking, uneven depth, no way to say what was explored or target residual states; poor scaling to real apps | P1 |
| 8 | No reproducible scenario artifact | A finding has free-text steps with no ordered driver actions, reset/seed, expected/observed state, or artifact references; cannot replay the failure deterministically | Every finding needs a human to re-create it; no regression suite, no shrinking, no trustworthy PR gate | P0/P1 |
| 9 | No bootstrap verification plan | Target onboarding leaves a running target and a `REPORT.md`; no claims, flows, test roles/credentials, shell bindings, reset strategy or baseline report | "Bootstrapped project" is not actually reviewed or tested after setup; every verification starts from scratch | P1 |
| 10 | No commit/PR modes or differential/regression flow | No ref/worktree input, no baseline/previous scenarios, no changed-flow selection, no full-vs-mock/role compare | Branch checks cannot be scoped; every run is exploratory; no cheap PR regression gate | P1 |
| 11 | Incomplete evidence and UX | Screenshots/video/trace/logs exist but findings lack evidence links; UI has no shell steps, claim coverage, state graph or live takeover; `replay verify` name means target boot proof, not app verification | Hard to review, export or trust findings; naming is confusing | P1/P2 |
| 12 | No fault injection, shrinking, quarantine or test export | Not implemented | Flaky/unreproducible findings cannot be triaged; no seed corpus; no Playwright/pytest export | P2 |

The current design is a strong first browser-agent skeleton: bounded actions,
same-origin policy, targeted source slices, checkpoints, SSE, evidence capture,
resume and Docker lifecycle are all useful. The work below extends it rather
than throwing it away.

## 4. Requirements and non-goals

### Must (v2)

1. **Composable drivers**: the verifier consumes capability drivers through
   interfaces; Chromium is one `BrowserDriver` adapter; a `ShellDriver` is a
   peer; future browser engines, shell backends, HTTP/DB drivers plug in
   without changing the verifier loop or tools.
2. **Bootstrapped project verification**: after target onboarding, a planner
   builds a persistent verification profile/plan (claims, flows, roles, reset,
   shell bindings, gaps) and a baseline run verifies the app thoroughly.
3. **Commit/PR verification**: bind a run to a target built from the exact
   revision; use fresh isolated target instances; verify changed/affected flows,
   prior scenarios and smoke claims; compare against base/baseline where
   possible.
4. **Fresh isolation**: each direction/session gets its own target instance or
   an explicitly documented reset policy; no shared mutable app state across
   parallel sessions; findings are reproduced from fresh state.
5. **Truthful verdict**: a separate referee derives the verdict from claims,
   always-on detectors and confirmed findings; the acting agent cannot declare
   `passed` on its own.
6. **Browser + shell**: bounded shell execution inside the target's declared
   service(s) for API/backend/DB/CLI checks and test-data setup; bounded browser
   execution for UI flows; one evidence/event spine.
7. **Explore states, not just clicks**: explicit state abstraction, frontier and
   coverage reporting; multiple exploration campaigns/directions; concise
   functional history in the model context.
8. **Reproducible evidence**: confirmed findings carry ordered scenario steps,
   reset/seed assumptions, expected/actual captures and linked screenshots,
   video/trace/logs/shell outputs.
9. **Local-first, no push/no hosted requirement**: runs on the existing local
   server/runtime; no new required dependency; local commits only while testing.

### Should (next)

- Scenario shrinking and export to Playwright/pytest.
- Regression pack from previous findings, flake quarantine.
- Human takeover/pause-step UI, plan review gate, auth-profile/test-data help.
- Baseline visual diffs (full vs mock, base vs head).

### Not in this design

- Proving all states (impossible); we report coverage and gaps.
- Full deterministic simulation/DST; black-box app stacks cannot be made
  globally deterministic without rewriting the system. Fresh resets, seeded
  data and recorded nondeterminism are the practical target.
- Replacing the target runtime with Firecracker/remote workers now; the
  `TargetRuntime` interface keeps that path open.
- Host shell access by default; shell always runs inside the target scope.

## 5. Proposed verifier architecture

```text
                    VerificationRequest (bootstrap | commit/pr | explore)
                                       |
                                       v
                        VerificationOrchestrator (control)
                    /             |                   \                \
        TargetRuntime        VerificationPlanner     Admission/      ScenarioStore
        adapter              (profile, claims,       scheduling      (baseline, regressions)
        (build/exec/reset)   diff, prior scenarios)                     |
                    \             |                                   /
                     v            v                                  v
                      SessionManager + verifier sessions (data plane)
                        /              |               \             \
                 Explorer         DriverSet           Referee       Evidence
                 state graph      BrowserDriver       detectors      screenshots, video,
                 frontier         ShellDriver         + claims       trace, logs, shell,
                 summary/history  (future: HTTP/DB)   fresh-state   events, states
                        \              |               reproduction        |
                         \             v                    |            /
                          +------> tool calls <-------------+-----------+
                                       |
                                  final verdict + report + findings + scenarios
```

### 5.1 Layers and responsibilities

1. **VerificationOrchestrator** (new, control plane; likely `src/verifier/`):
   - Accepts a request `{kind, targetId/targetRoot/instance, mode, revision,
     base, instruction, directions, driverConfig, budgets}`.
   - Resolves target manifest/profile and source context.
   - Ensures a target built from the expected revision: uses `TargetRuntime`
     adapter to build/boot/reset/teardown; allocates one fresh target instance
     per direction (bounded by capacity), or falls back explicitly to a shared
     instance when no runtime is available (marked in the report).
   - Calls `VerificationPlanner` before sessions; dispatches sessions; stops on
     abort; cleans up instances; collects telemetry.
   - Owns the group-level verdict/report across directions.
2. **TargetRuntime adapter** (interface in `src/target.ts`/new
   `src/verifier/target-runtime.ts`; implementation wraps existing Docker/Compose
   target functions):
   - `inspect(root, manifest, name)` → instance, revision, imageId, mode,
     entryUrl, healthy.
   - `build(root, manifest, revision?)`, `start(root, manifest, {name, mode,
     port?, revision?})`, `reset(...)`, `stop(...)`.
   - `captureExec(root, manifest, name, {service, argv, timeoutMs})` → bounded
     `{code, stdout, stderr, timedOut, truncated, durationMs}`. This is a new
     non-interactive capture function; `execInTarget` stays for CLI streaming.
   - Future implementations: Firecracker, remote pool, local process shell.
3. **VerificationPlanner**:
   - Reads/writes a `VerificationProfile` for a target (see §6) and derives a
     `VerificationPlan`: claims, target flows, roles/test data, reset policy,
     shell service allowlist, baseline scenarios.
   - For `commit`/`pr`: computes `SourceContext`, maps changed files to
     likely flows/claims, tags mandatory smoke claims and previous failing
     scenarios, attaches base revision when available.
   - For `bootstrap`: creates a plan from repo docs/routes/schema, existing
     target profile and optional shell/browser discovery. Writes the plan as an
     artifact; can promote a reviewed profile into `.replay/target/verify.json`.
4. **Verifier session** (extends current `SessionManager` session):
   - Uses a `DriverSet`; tools are generated from the available driver
     capabilities.
   - Runs explorer loop with state graph and concise history; persists
     checkpoints.
   - Emits structured driver events and evidence; candidate findings are
     proposed, then passed to the Referee.
5. **Referee** (new, pure/deterministic where possible):
   - Runs always-on detectors and planned claim assertions over recorded
     evidence; optionally runs a fresh-state reproduction using the recorded
     scenario through the same drivers; can use a separate model call only for
     non-deterministic judgment (UI/UX), never as the sole pass/fail oracle.
   - Produces confirmed findings, blocked/inconclusive items and the derived
     verdict; writes referee log in artifacts.
6. **ScenarioStore / EvidenceStore**:
   - Typed scenarios and evidence; scenario steps are driver-agnostic typed
     actions (`browser.click`, `browser.navigate`, `shell.exec`, ...).
   - Each finding links to step seqs and artifacts; evidence artifacts are
     hashed (SHA-256) in metadata for integrity.
7. **UI / CLI**:
   - Session view: driver badge, shell steps, claims/coverage, referee result,
     findings with evidence and reproduction status; live toggle/takeover and
     stop.
   - Compare: claims matrix, coverage and confirmed failures across directions.
   - CLI/API: extend `POST /api/sessions` and `replay run`; no parallel API
     until needed.

### 5.2 Control plane vs data plane

- **Control plane**: request validation, target/profile resolution, admission
  (active sessions + target-instance budget), provisioning/fresh instances,
  plan generation, schedule/launch directions, referee scheduling and final
  verdict. It does bounded, explicit work before and after sessions.
- **Data plane**: per-session model/tool loop, driver actions, log/evidence
  writes, checkpoints. It never creates or destroys target instances directly;
  it receives a `SessionScope` with entryUrl, instance id, driver descriptors
  and limits.
- **Batching**: telemetry and artifact collection happen at finalize; target
  startup/image builds are once per revision and shared across groups where
  safe (Docker build lock already exists); shell/browser calls are serialized
  per session (`toolCallConcurrency: 1`), with bounded global instance/active
  session limits.

## 6. Target binding and verification profile

Add an optional authored profile next to the target, **not** in the runtime
manifest (keeps target runtime contract stable): `.replay/target/verify.json`
(or a `verification` section generated in the target files). Versioned, bounded
JSON, authored/reviewed during bootstrap and safe to commit. No secrets in it;
credential values are referenced by environment-variable names or generated
local defaults.

```json
{
  "version": 1,
  "shell": {
    "default_service": "app",
    "allowed_services": ["app", "postgres"]
  },
  "roles": [
    { "id": "admin", "username_env": "VERIFY_ADMIN_USER", "password_env": "VERIFY_ADMIN_PASSWORD" }
  ],
  "reset": { "strategy": "fresh" },
  "claims": [
    {
      "id": "bookmark-save-persists",
      "title": "Creating a bookmark saves it and keeps it after reload",
      "criticality": "blocker",
      "roles": ["admin"],
      "steps": ["open /bookmarks/new", "submit a unique URL and title", "reload /bookmarks"],
      "oracles": [
        { "kind": "ui_text", "text": "bookmark title", "where": "bookmarks" },
        { "kind": "db_row", "service": "app", "query": "..." }
      ]
    }
  ],
  "flows": ["login", "bookmark create", "bookmark search", "edit", "logout"],
  "gaps": ["Stripe checkout cannot complete locally"]
}
```

`verify.json` is optional. For targets without it, bootstrap mode may generate a
plan artifact (`verification-plan.json`) from the repo and runtime context, and
propose a `verify.json` diff for the owner to review. The target run remains
possible in browser-only, shared-target mode (current behavior), but reports
lower coverage and `inconclusive` if required claims were not exercised.

### 6.1 Claim/oracle schema (P0 subset)

Keep P0 small and deterministic:

- `ui`: element visible/absent, text present/absent, URL/path match, input
  value, title, count of visible rows.
- `http`: request/response via shell (`curl`) or future HTTP driver; status
  class, JSON field, location header.
- `db`: shell-run query/scalar check on the declared data service.
- `detectors`: console error/page error, >=500 response, failed expected-success
  request, unhandled dialog, blank/error route, telemetry error event.
- `persistence` / `metamorphic` (implemented as scenarios): reload keeps saved
  state; double-submit does not duplicate; filter/sort consistency; mode parity
  (`full` vs `mock`); role cannot see another role's resource.
- `differential` (P1): base vs head state/screenshot/DB response comparison.

Free-form findings still use the model/referee, but claims with deterministic
oracles must pass/fail without model discretion.

## 7. Driver composability

### 7.1 Core interfaces (conceptual)

```ts
interface DriverDescriptor {
  readonly id: string;                 // "playwright:chromium", "target-exec:compose"
  readonly kind: "browser" | "shell" | string;
  readonly version: string;
}

interface DriverArtifacts {
  readonly files: readonly string[];   // relative to artifacts dir
}

interface DriverScope {
  readonly sessionId: string;
  readonly targetUrl: string;
  readonly targetRoot: string | null;
  readonly targetInstance: string | null;
  readonly artifactsDir: string;
  readonly signal: AbortSignal;
  readonly emit: (type: string, data: Record<string, unknown>) => void;
}

interface CapabilityDriver<Action, Observation> {
  readonly descriptor: DriverDescriptor;
  start(scope: DriverScope): Promise<Observation>;
  execute(action: Action): Promise<Observation>;
  close(): Promise<DriverArtifacts>;
}

interface DriverSet {
  readonly browser?: CapabilityDriver<BrowserAction, DriverObservation>;
  readonly shell?: CapabilityDriver<ShellAction, DriverObservation>;
}
```

`BrowserAction` covers `snapshot`, `click`, `type`, `press`, `navigate`,
`scroll`, `back` (plus later `upload`, `select`, `wait_for`, `screenshot`). A
`PlaywrightBrowserDriver` takes `engine: "chromium" | "firefox" | "webkit"`,
launch options and a context factory; the agent never imports Playwright or
knows the engine. Driver descriptors are recorded on the session.

`ShellAction` is a bounded command:

```ts
interface ShellAction {
  readonly command: string;            // 1..2,000 chars, executed inside container
  readonly service?: string;           // must be in profile.allowed_services
  readonly cwd?: string;               // optional inside-container cwd
  readonly timeoutMs?: number;         // default 20,000, max 60,000
}
interface ShellObservation {
  readonly driverId: string;
  readonly service: string;
  readonly exitCode: number;
  readonly stdout: string;             // truncated marker if cap reached
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly truncated: boolean;
  readonly durationMs: number;
  readonly shellCallId: string;
}
```

`TargetShellDriver` calls `TargetRuntime.captureExec`; it cannot execute on the
host. If no allowed shell service is declared, the shell driver is not
installed for the session (the model sees no shell tool). If a future backend
runs commands in a VM, SSH host or local test shell, only the driver
implementation changes.

### 7.2 Tool registry

`createTools` becomes `createTools(driverSet, sessionState)`: it registers the
browser tool set only when a browser driver is present, the `shell` tool only
when a shell driver is present, and always `read_file` (source attached) and
`finish`/`propose_finding`. Tool names stay simple (`shell`, existing browser
names) so prompts and UI remain stable. Every action returns a bounded text
observation and persists a structured `step` event with `driverId`, action,
args hash, outcome flags, artifact paths and duration. `shell` is not counted
as a browser action; it has its own counter, total time budget and event type.

### 7.3 Future driver slots

- Browsers: Playwright `chromium/firefox/webkit`, remote browser providers, or
  WebDriver BiDi adapters — same `BrowserAction` contract.
- Shells: Docker Compose exec (first), Firecracker/VM guest exec, SSH/remote
  sandbox, local dev shell (explicitly configured, never default).
- Optional future capabilities: `http` (request tool for APIs without curl),
  `db` (typed query driver), `mail`/`sms`/`clock` test adapters, fault proxy. Add
  only when they remove real friction; shell covers most P0/P1 cases.

## 8. Verification flows

### 8.1 Bootstrap a project

1. Existing `replay-target` onboarding creates `.replay/target.json` + Compose/
   Dockerfile/proxy/stubs and passes `replay verify --mode ...`; it leaves one
   `agent` instance up. Extend the skill profile with optional
   `.replay/target/verify.json` facts it can document: shell service, test
   roles/credentials (env names), reset strategy, key flows, existing gaps.
2. `VerificationOrchestrator` starts `kind: "bootstrap"`:
   - Resolve target profile; build/start fresh target from current revision;
     verify revision and health.
   - Planner builds `VerificationPlan` from README/docs/routes/schema, target
     modes/services/gaps, profile claims and shell discovery (e.g. list routes,
     check API health, inspect DB tables). It records claims, flows, coverage
     targets and blocked gaps.
   - Run baseline directions (the four existing direction labels, or campaign
     configs) against isolated fresh instances; if browser-only target, run
     browser-only and mark backend/DB claims blocked/unverified.
   - Referee confirms findings, writes baseline report, scenarios and coverage;
     propose/update `verify.json` and regression pack.
3. Bootstrap succeeds when the target boots, the plan exists, required smoke
   claims pass (or are explicitly blocked with reason), no confirmed blocker
   findings exist, and coverage/claims report is complete. `passed` does not
   mean the app has no bugs, only that the declared baseline checks passed.

### 8.2 Verify a commit or PR branch

1. Input: target/repo root or worktree path, mode, revision/ref (default
   current HEAD), optional base ref, instruction/claims scope. For a PR branch,
   use a worktree checkout (super tree or any checkout); web app receives
   `targetRoot`/`repoRoot` pointing at that worktree.
2. Resolve `SourceContext` and target profile; compute changed-file impact map
   (routes/APIs/DB migrations/services). Build image once for the exact
   revision and lock builds per target/root. Do not reuse an instance with a
   different revision/image fingerprint.
3. Allocate fresh target instances for the group's directions
   (`verify-<group>-<index>`), each on its own loopback port and volumes; boot
   with mode; record `targetBinding` on every session. If capacity is short,
   either wait with bounded admission or run directions serially after fresh
   reset; never silently share mutable state.
4. Select plan: mandatory smoke claims + changed-flow claims + prior confirmed
   findings/regression scenarios touching changed areas + always-on detectors.
   For base-vs-head differential, build/run base instance when requested and
   budget allows; otherwise compare with stored baseline artifacts.
5. Run campaigns (directions) isolated; explorer proposes findings; referee
   reproduces on fresh state; derived verdict/report posted with evidence and
   unverified claims/gaps.
6. Teardown fresh instances, keep artifacts/telemetry; optional leave one
   instance only when requested for a human/tester UI takeover.
7. CI integration: `POST /api/sessions` (extended) or CLI `replay run` returns
   structured result; exit 0 only for derived `passed`, nonzero for `failed`,
   `blocked`, `inconclusive` with machine-readable code.

### 8.3 Explore an already-running URL

Keep the current ad-hoc flow for developer use: `POST /api/sessions` with
`targetUrl`, no target root; browser driver only unless a target root/instance
is supplied. It is explicitly labeled "ad-hoc browser exploration" with no
fresh-target/revision guarantee; verdict is `unknown`/`inconclusive` unless
claims/detectors prove pass/fail. This preserves local quick checks without
weakening the verified modes.

## 9. State exploration and oracles

### 9.1 State graph and frontier

- Define an `AppState` abstraction:
  `route + role + normalized interactive/DOM signature + key data counts/labels`
  (optionally DB/API fingerprint via shell). Exclude volatile tokens/timestamps;
  cap the state card at 4,000 chars. Store `stateId = sha256(state signature)`.
- `StateGraph` per session (max 500 states, 2,000 edges, bounded frontier 64)
  is persisted as `states.json`/events. Each node stores UI/route/role, a
  representative screenshot, and claims/observations; edges store action kind,
  args, driver, result and step seq.
- Frontend: each action first tries cheap new-state discovery; dedupe
  near-duplicate states (URL/DOM functional signature). Frontier priorities:
  uncovered claims first, changed-flow relevance, new-state yield, risk
  (destructive/irreversible after approval), then novelty/depth.
- Portfolio (P1): broad cheap crawl/markov exploration builds the state graph,
  LLM explorer targets uncovered functional states, shell/shell-based residual
  probes cover backend/DB/API. For P0, the LLM explorer uses a compact frontier
  list and state summary; no need to build a full crawler yet.

### 9.2 Context discipline

- Do not append full 12k snapshots to model history every step. Keep:
  - last observation (bounded),
  - a concise **functional history** (e.g. "signed in as admin; created
    bookmark X; reload shows empty list") max 4,000 chars,
  - open claims/frontier summary max 2,000 chars,
  - recent 6–10 actions/observations plus step index.
- Full snapshots/artifacts stay in session store for the referee/UI; the model
  can request a snapshot when needed. This directly follows the 2026 state
  abstraction study: concise, functionality-level context works best for LLM
  strategies.

### 9.3 Oracles and referee

1. **Always-on detectors** on every step/session: page errors, console errors
   (excluding known third-party/blocked origins), HTTP 5xx, failed expected
   success requests, unhandled dialogs, app telemetry `error` events, blank/
   broken routes. These are deterministic; failures become candidate findings
   with evidence refs.
2. **Planned claims**: `VerificationPlan.claims` with typed oracles. The
   explorer is told which claims belong to its campaign; shell/browser actions
   verify them. The referee independently evaluates deterministic claim
   assertions from recorded observations/artifacts, not from model prose.
3. **Exploratory findings**: explorer proposes a structured candidate via
   `propose_finding` (not final). Referee reproduces from fresh state:
   - reset/recreate fresh target (fresh reset policy),
   - execute the normalized scenario steps through drivers,
   - compare observed state/expectation and artifacts,
   - classify `reproduced`, `blocked` (environment/precondition),
     `inconclusive` (non-deterministic/LLM-only) or `not_reproduced`.
   Only `reproduced` becomes a confirmed failure. The judge can be deterministic
   checks plus a separate model call with a referee prompt for subjective/UI
   expectations; the model never receives the explorer's chain of thought as
   truth.
4. **Derived verdict**:
   - `failed` if any confirmed finding or failed deterministic claim;
   - `blocked` if target/driver/precondition blocks required claims;
   - `passed` only if all required claims verified, always-on detectors clean,
     minimum coverage met and no confirmed findings;
   - `inconclusive`/`unknown` if budgets/time ran out, coverage threshold was
     not met, or findings remain unreproduced. (Add `inconclusive` to
     `SessionVerdict`; keep `unknown` for legacy/unusable records.)
   The acting agent's `finish` call only ends its work and supplies its
   narrative; it cannot force `passed`.
5. **Direction campaigns**: reuse labels for UI compatibility but give each a
   distinct scope/budget (e.g. Primary flows → happy paths + changed flows;
   Edge cases → validation/limits/empty/error; Navigation and stubs → links,
   back/refresh, stubs; State and reliability → persistence, reload,
   concurrency/idempotency/roles). Each uses its own fresh target; group compare
   shows claims/coverage/findings matrix.
6. **Scenario artifact**:
   ```json
   {
     "id": "sc-...",
     "version": 1,
     "findingId": "f-...",
     "initial": { "reset": "fresh", "targetMode": "full", "seed": "...", "role": "admin" },
     "steps": [
       { "driver": "browser", "action": "navigate", "url": "/bookmarks/new" },
       { "driver": "browser", "action": "type", "ref": "e3", "text": "..." },
       { "driver": "shell", "action": "exec", "service": "app", "command": "..." }
     ],
     "expected": "...",
     "observed": "...",
     "evidence": ["steps/0007.png", "video.webm", "trace.zip", "shell/0001.txt"]
   }
   ```
   Store under `data/web-sessions/<id>/scenarios/`; stable scenarios can be
   promoted to a regression pack and exported (Playwright/pytest) in P2.

## 10. API, CLI and UI changes

### 10.1 Extend `POST /api/sessions` (minimal, backward compatible)

Add an optional `verification` object to the existing request:

```json
{
  "instruction": "Verify the bookmark branch.",
  "targetId": "c-...",
  "targetRoot": "/path/to/worktree",
  "kind": "explore",
  "directions": 4,
  "maxSteps": 40,
  "verification": {
    "kind": "bootstrap | commit | pr | explore",
    "revision": "HEAD",
    "base": "main",
    "freshTargets": true,
    "driverConfig": {
      "browser": { "driver": "playwright", "engine": "chromium", "headless": true },
      "shell": { "driver": "target-exec", "enabled": true }
    },
    "resetPolicy": "fresh"
  }
}
```

Defaults preserve current behavior: `kind: "explore"`, `freshTargets: false`,
browser Playwright Chromium, no shell unless enabled and profile/service is
valid. Server validation rejects unknown drivers/engines/services and over-limit
values. Response adds `verificationId`/group metadata and each session's
`targetBinding`, `drivers`, `planVersion`, `coverage`, `referee`.
New events: `driver`, `state`, `shell`, `claim`, `finding_candidate`,
`referee`, `verification.status`. Existing `step`, `log`, `usage`, `finish`,
`result`, `artifacts` remain.

### 10.2 CLI

- Keep existing commands; add flags to `replay run`:
  `--kind <bootstrap|commit|pr|explore>`,
  `--fresh-targets`, `--shell` / `--no-shell`,
  `--browser-engine <chromium|firefox|webkit>`, `--revision`, `--base`.
  `--target-root`/`--target-instance` already exist and become first-class for
  shell/fresh targeting.
- `replay verify` stays the target boot/reset proof loop for compatibility, but
  help/UI labels it "verify target runtime (boot/setup)" and the app verifier is
  "verify app". Add a clear alias later if naming remains confusing (do not
  rename the target command in the first patch).
- `replay verify` output should include observed revision/image ID and target
  binding, so callers can assert the right build.

### 10.3 UI

- Session page: driver chips (`browser: playwright/chromium`, `shell:
  target-exec:app`), target binding (instance, mode, revision, fresh/shared),
  shell steps with exit code/output, claim coverage, referee report, findings
  with evidence links and `confirmed/blocked/inconclusive` states; scenario
  replay button later.
- Compare page: claim coverage and confirmed failures across directions;
  mark distinct sessions and target instances.
- Tester mode (P1): pause/step/takeover browser, take over auth/2FA, approve
  destructive shell commands (optional policy), inspect evidence while run is
  live. Borrowed from Hercules/auto-browser human-takeover UX.
- Agent page: select bootstrap/commit/explore; show driver availability and
  capacity (fresh instances).

### 10.4 Limits

All limits are explicit and asserted at boundaries; the table extends the
existing agent/target limits.

| Resource | Limit | Unit |
| --- | --- | --- |
| Active web sessions | 1–12, default 5 | sessions |
| Directions per verification group | 1–4 | sessions |
| Fresh target instances per group | 1–4 (matches directions) | instances |
| Concurrent fresh verifier instances (server-wide) | 1–8, default 4 | instances |
| Browser engine | `chromium` (P0), future `firefox`, `webkit` | enum |
| Browser actions per session | 1–60, default 40 | actions |
| Shell calls per session | 0–30, default 30 (0 = disabled) | calls |
| Shell command length | 1–2,000 | chars |
| Shell command timeout | 1,000–60,000, default 20,000 | ms |
| Total shell execution time per session | 120,000 | ms |
| Shell stdout + stderr returned per call | 16,000 | chars |
| Allowed shell services per profile | 16 | services |
| Shell output artifact per call | 32,768 | bytes |
| Verification claims per plan | 200 | claims |
| Source reads per session | 12 (existing) | calls |
| Run timeout | 15 min default, 60 min max (existing) | ms |
| State graph nodes per session | 500 | nodes |
| State graph edges per session | 2,000 | edges |
| Frontier entries per session | 64 | states |
| State card summary | 4,000 | chars |
| Scenario steps | 80 | steps |
| Evidence links per finding | 32 | links |
| Findings per session | 30 (existing) | findings |
| Referee reproduction attempts | 2 | attempts |
| Checkpoint messages/chars | 200 / 1,200,000 (existing) | messages/chars |
| Tool output | 16,000 (existing) | chars |
| Target readiness/build/stop | manifest limits (existing) | ms/s |

All counts are persisted in checkpoints and asserted before writes, so restart
cannot reset budgets. `shell` calls have separate count and time counters;
browser actions cannot borrow unused shell budget.

## 11. Fault model

| Fault | Behavior |
| --- | --- |
| Docker unavailable / build fails / target never healthy | Verification `blocked` with exact command/error and last bounded logs; no browser session starts if fresh target required; partial instances cleaned up; never report `passed` |
| Target revision/image mismatch | Fail closed before launch; record `{expectedRevision, actualRevision, imageId}`; request rebuild/fresh start |
| Fresh instance allocation fails (port/volume/resource cap) | Group admission bounded; remaining directions stay queued/blocked with explicit reason; cleanup partial instances; no accidental shared-state fallback unless caller explicitly chose `freshTargets: false` |
| Browser launch/crash/disconnect | Driver returns error artifact; session ends with `failed`/`inconclusive` depending on state; do not mark passed; close context and preserve logs |
| Shell command exits nonzero | Normal observation (`exitCode`) returned to model; not a crash; emitted as shell step |
| Shell command timeout | Killed bounded; `timedOut: true`, partial output returned; total shell time budget charged; no host process survives |
| Shell output overflow | Captured up to cap; `truncated: true`; full output not unbounded in memory; artifact bounded |
| Shell service missing/not allowed/host path escape | Tool operating error returned to model; rejected event; no execution |
| Model floods calls / loops | Per-action, shell-call, time, token/checkpoint limits; finish summary says budget exhausted; referee verdict `inconclusive`/`unknown`, never `passed` |
| Finding cannot be reproduced | Marked `not_reproduced`/`inconclusive`; stays out of confirmed failures; listed in quarantine; evidence retained |
| Flaky nondeterminism | Reproduction attempts ≤2; if inconsistent, quarantine; require 10/10 or deterministic scenario before promotion to regression gate |
| Server restart mid-run | Resume from checkpoint up to active caps; target bindings persisted; re-provision fresh instance or fail blocked if gone; never silently continue against unknown URL |
| Concurrent sessions/restarts | Per-instance and build locks in target runtime; server admission bounds; idempotent teardown; orphan cleanup |
| Telemetry unavailable/corrupt | Bounded read, `malformedLines` reported; artifact marked missing; does not mask app failures |
| App content prompt injection | Model prompt treats app text as untrusted data, tools restricted to target/same-origin/shell policy; shell cannot run on host; never expose secrets in logs |

## 12. Napkin math

- **Target provisioning cost:** existing benchmarks show Linkding compose verify
  pass in ~74 s with warm images; PocketBase ready ~61 s, reset ~5 s; Umami
  ready ~20 s, reset ~18 s. Four isolated fresh instances add roughly 4× boot
  time/CPU in parallel (SPOF: Docker daemon/disk/CPU; cap concurrent fresh
  instances at 4 default, configurable 1–8). Build is once per revision with
  existing lock; instance boots can run concurrently. For heavy stacks, the
  admission cap serializes groups; per-direction runtime state isolation is
  worth ~seconds–tens of seconds compared with hours of manual QA.
- **Reset per scenario:** Umami-like 18 s fresh reset cannot run after every
  action (100 actions × 18 s = 30 min). P0 resets per direction and per
  candidate finding (≤2 attempts); P1 adds endpoint/DB-snapshot reset for
  sub-second replay.
- **Shell budget:** 30 calls × max 60 s is too large; total 120 s per session
  caps worst case. Typical verification: 5–15 curl/CLI/DB calls at <1 s each;
  output 16 KB × 30 = 480 KB per session, negligible disk.
- **State graph memory:** 500 nodes × 4 KB state card ≈ 2 MB per session; 4
  sessions ≈ 8 MB; snapshots/screenshots live on disk via artifacts, not all in
  memory/context.
- **Model context:** replacing full 12 KB snapshots per step in history with
  last observation + 4 KB functional summary + 2 KB frontier + recent actions
  keeps context roughly flat rather than growing linearly with step count; full
  evidence remains in artifacts for referee/UI.
- **Run time:** existing default 15 min covers 4 parallel directions; fresh
  provisioning adds one-time boot, shell calls capped at 120 s. A bootstrap
  onboarding verification should target under 10 min warm-cache; PR checks
  should use the regression pack + affected flows first, exploring only when
  needed.
- **Disk:** screenshots (40 actions × ~100–300 KB), video (~1–5 MB), trace
  (few MB) per session; shell artifacts ≤ 30 × 32 KB = 1 MB; within existing
  per-session artifacts bounds. Store scenarios/state graphs as JSON.

## 13. Interfaces and ownership summary

- `TargetRuntime` (`src/target.ts` adapter): only component allowed to call
  Docker/Compose; adds `captureExec` and revision/image inspection; future
  runtimes implement same interface.
- `VerificationOrchestrator` (`src/verifier/`): owns admission, target
  provisioning, plan generation, session dispatch, teardown, group verdict and
  artifacts. No direct browser/shell implementation.
- `DriverSet` (`src/verifier/drivers/`): browser/shell drivers implement typed
  contracts; `PlaywrightBrowserDriver` wraps current `BrowserDriver` logic;
  `TargetShellDriver` wraps target runtime capture. No agent code imports
  Playwright or Docker.
- `SessionManager`: one session executes one driver set + explorer; persists
  events/checkpoints/artifacts; exposes verdict/result to orchestrator. No
  target lifecycle calls inside session execution.
- `Referee`: derives pass/fail from plan claims/detectors/reproduction; owns
  verdict; can call a separate model only as an adjudicator with bounded input.
- `ScenarioStore`: typed scenario/evidence artifacts; used by referee, API/UI
  and future export.

## 14. Phased plan and acceptance criteria

All work is local commits only; do not push until the self-host loop in §15
passes and the owner approves. No new runtime dependencies are expected;
Playwright/Playwright-core already present.

### Phase 0 — composable truth (start here)

1. **Driver interface refactor**
   - Extract `BrowserDriver` behind a capability driver interface; preserve all
     current browser tool behavior and artifacts; record driver descriptor
     (`playwright:chromium`) and browser engine config on session.
   - Acceptance: existing 39 tests + new driver contract tests pass; existing
     sessions behave identically with default config; a test can instantiate
     the browser driver with a stub engine factory without importing agent.ts.
2. **Shell capability**
   - Add `captureInTarget`/`TargetRuntime.call` with bounded stdout/stderr,
     timeout cancellation and service allowlist; implement `TargetShellDriver`;
     tool schema/prompt/events/UI shell step; add shell limits to checkpoints.
   - Acceptance: on a Linkding target, verifier can run a read-only app/DB
     command and observe bounded output; non-allowlisted service, host-looking
     command paths and timeout return controlled errors, no host execution; shell
     budget cannot be reset by checkpoint/resume.
3. **Independent referee + reproducible findings**
   - Add structured candidate finding tool, scenario artifact, fresh-state
     reproduction attempts (≤2), evidence links/hashes and derived verdict
     (`passed|failed|blocked|inconclusive`). Acting `finish` no longer sets
     `passed`.
   - Acceptance: a seeded Linkding bug (`form.save()` removed) produces one
     confirmed blocker with scenario steps/evidence after fresh reset; a
     fabricated finding does not become confirmed; a run where the model says
     "passed" but a deterministic claim fails returns `failed`.
4. **Isolated fresh targets per direction + revision binding**
   - Add orchestrator target binding: build once per revision, boot one fresh
     instance per direction when `freshTargets` enabled, verify instance
     revision/image, teardown all, admission cap; preserve shared-URL fallback
     as explicitly labeled ad-hoc mode.
   - Acceptance: four Linkding directions each run against distinct instance
     URLs/ports/volumes; one direction mutating data does not affect another;
     revision mismatch is rejected before launch; all instances cleaned up
     after normal/stop/error.

### Phase 1 — bootstrap and PR quality

5. **Verification profile and bootstrap mode**
   - Add `.replay/target/verify.json` schema/read/write, generated plan
     artifact, bootstrap orchestration and baseline report; extend target skill
     to capture shell service, roles/test data references, reset strategy and
     flows.
   - Acceptance: a fresh checkout (Linkding, then one new repo) is onboarded,
     bootstrap runs with plan/claims, isolated directions and shell backend
     checks; report lists claims verified/blocked, coverage, confirmed findings
     and gaps; no secrets in artifacts.
6. **State graph, frontier and concise history**
   - Add state abstraction/state graph persistence, frontier selection, compact
     functional history/context builder, coverage report and direction
     campaigns; keep full evidence out of model context.
   - Acceptance: replaying a seeded multi-step flow records distinct states and
     dedupes duplicate pages; budget exhaustion yields `inconclusive` with
     unverified states/claims; model context stays under configured bound on a
     40-action run; coverage report reflects actual states/claims.
7. **Commit/PR mode and regression pack**
   - Add revision/base/worktree inputs, changed-file impact mapping, prior
     scenario/regression selection, optional base differential, fresh-target
     allocation, CLI/API fields and CI-friendly exit codes.
   - Acceptance: buggy `feature/bookmark-create` returns failed with
     confirmed finding; fixed commit passes same scenario on fresh target;
     unchanged area tests are skipped by declared selection with a safe
     full-smoke fallback; result deterministic on 2 consecutive runs (or
     classified flaky/quarantined).
8. **Oracle pack and evidence UX**
   - Implement deterministic claim oracles (UI/HTTP/DB/persistence/role/mode
     parity), always-on detectors, finding evidence links in UI/API, compare
     claim/coverage matrix; add tester view shell/repro details.
   - Acceptance: seeded backend/DB bug is found through shell/oracle as well as
     UI; each finding shows exact steps/evidence/repro result; compare view
     shows per-claim outcomes across four directions.

### Phase 2 — scale and polish

9. Fast reset levels (endpoint/snapshot/DB template), scenario shrinking,
   Playwright/pytest export, regression corpus promotion, flake quarantine
   policy.
10. Human takeover / auth-profile tester UI, fault proxy/fault plans, additional
    browser engines and shell backends behind the same interfaces, remote/CI
    runner adapter.

## 15. Self-host test loop (mandatory before push)

The repository is public; origin is at `NekoResearch/replay`. While this work
is in progress:

1. Keep changes on local `main` (or local feature branch) and commit locally
   only; **never `git push`** until the changes pass this loop and the owner
   approves.
2. For every code change run the existing checks:
   `bunx tsc --noEmit`, `bun test`, `bun run build`, and any new targeted tests.
3. Start the local Replay server (`bun run web` / `replay web` at
   `http://127.0.0.1:4174`). Use the existing `Self host` target
   (`http://127.0.0.1:4174/`) and run Replay's own verifier against the app
   itself to exercise new UI/API behavior and catch regressions.
4. Use at least two real targets for driver verification: `Self host` for the
   local app UI, and Linkding (`http://127.0.0.1:50700`, target root
   `/Volumes/Workspace/snroshan/nekoresearch/examples/linkding`) for shell/DB
   and fresh multi-instance verification. Use other bootstrapped examples
   (PocketBase/Umami/Outline) as the tests grow.
5. Verify the API/CLI surface through both the web UI/SSE and
   `replay run ... --wait --json`; inspect the produced events, findings,
   scenarios, artifacts and cleanup state. Keep one instance only if needed and
   clean up any extra verification instances.
6. Only after the local checks and self-host verifier runs pass, present the
   evidence and ask whether to push the local commits to origin.

## 16. Open decisions for the owner

Recommended default in each row is the first option; implementation starts
after the owner chooses or accepts defaults.

| Decision | Options / recommendation | Why it matters |
| --- | --- | --- |
| P0 scope | **A: driver abstraction + shell + referee/fresh repro + fresh isolated targets**; B: add state graph/bootstrap/PR first | A establishes truth and composability before scaling exploration; B risks building exploration on untrustworthy verdicts |
| Shell policy | **A: target-container shell only, service allowlist in profile, shell disabled if no profile**; B: host shell opt-in; C: no shell | Safety/isolation; shell unlocks backend/DB/API testing |
| Verdict authority | **A: referee derives pass/fail; model cannot set passed; add `inconclusive`**; B: model sets status but referee warns | A eliminates self-grading and false passes |
| Isolation | **A: fresh target per direction with global cap (default 4); explicit shared mode only for ad-hoc URLs**; B: shared target/reset serial | A makes parallel directions and findings reproducible; costs boot time/resources |
| API shape | **A: extend existing `POST /api/sessions` + `replay run` flags, one session group per verification**; B: new `/api/verifications` endpoint | A is backward compatible; B is cleaner but a larger surface change |
| Profile location | **A: `.replay/target/verify.json`, optional, no secrets**; B: store only in web database | A travels with repo/worktree, reviewable by git; B is easier but does not ship with target |
| Browser default | **A: keep Chromium default, engine parameterized now, add Firefox/WebKit tests in P2**; B: install all engines in P0 | A avoids heavy installs while keeping swap path |
