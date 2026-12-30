# Time-bounded QA agent architecture

Status: implemented. This document redesigns Replay's execution, verification
and benchmark architecture from first principles after the local QA Bench
analysis. The implementation map is in section 9.

## 1. Why this redesign is needed

The QA Bench baseline used the frozen Replay build at `3d95bd2` (the commit
that only added the invariant-model design document, before any
`src/core/invariants/` implementation). It produced:

- 100 scored runs out of 120 planned successful slots.
- Raw score 115; QA Bench per-pass 60-minute score equivalence 13.7.
- Mo's published 60-minute score is 588.7, with 269.3 matched reference bugs.

Four compounding failures explain the gap:

1. **Referee verification discarded most candidates.**
   - 359 candidate findings were proposed across 113 sessions.
   - 137 were confirmed; 222 (62%) were quarantined.
   - 131 were skipped after referee budget exhaustion and 17 hit the referee
     time budget, plus browser timeouts and reset failures.
   - 39 completed sessions had zero confirmed findings despite having
     quarantined candidates.
   - One Twenty session produced five concrete candidates; the first candidate
     replay timed out, the other four were skipped, and the session reported
     zero findings.
2. **A hard 120-action cap replaced the benchmark time budget.**
   - 99 completed sessions averaged 113 steps; 82/99 used at least 110.
   - 60-minute runs averaged only ~23 minutes and stopped at the action cap.
   - Mo and the other benchmark agents are time-budgeted.
3. **Infrastructure failures were mixed into agent results.**
   - 20 resume failures plus 13 baseline failed sessions and 14 launch
     failures.
   - Most Twenty and Metabase failures were Docker image platform mismatches
     (`linux/amd64` digests on an ARM host) without a platform request.
   - Other failures were daemon connectivity and startup timeouts.
4. **The exploration policy prioritized the wrong work.**
   - Confirmed findings were mostly layout/UI (48) or crash/error (37); only
     2 were data/query and 27 workflow.
   - Metabase and Twenty scored zero; Saleor scored one hit.
   - Slow hydration, login/setup overhead and repeated viewport/scroll checks
     consumed the useful budget. The agent did not reach deep stateful
     workflows such as custom objects, queries, dashboards, workflows,
     persistence and role boundaries.

The invariant model improves oracle construction, provenance and
verification correctness. It does not by itself fix these execution,
verification-fairness, infrastructure or exploration-priority failures.

### 1.1 Core issues in the current Replay tool

| QA Bench failure | Core issue in current tool/code | Design resolution |
| --- | --- | --- |
| 222/359 candidates quarantined; 39 zero-finding sessions despite candidates | `referee.evaluateAllCandidates` checks the deadline only before each candidate, runs reset/launch/replay without per-attempt cancellation, and reports skipped candidates only as quarantined/absent | Candidate ledger never drops; two-tier verification; fair per-candidate slices; fail-open unverified reporting; confirmation policy preserved (§3.4, §3.5, §4) |
| First slow candidate starves the queue | One global referee deadline derived from step count; no abortable browser/shell/target operations; queued `SerializedBrowser.close` cannot cancel an in-flight step | `DeadlineView` on every runtime operation; per-attempt owned context/worker with out-of-band dispose; abortable reset/replay; cleanup/leak tests (§3.5, §3.6, §6) |
| Verification corrupts/kills explorer target | `runScenario` resets the session target (`down -v`/recreate) before every attempt; Compose targets have no snapshot/clone; reset while explorer attached destroys cookies/DB state | Explicit `VerificationTargetProvider` lease; isolated clone only when supported; safe post-exploration sequential mode; forbidden active-target reset; no pretend Compose clone fallback (§3.5) |
| Sessions stop at ~half the 30/60m budget | Hard `BROWSER_ACTIONS_MAX=120`, `agentStepLimit`, direction `browserActions`, runner `--max-steps`; system prompt asks to reserve action counts | Wall-clock session deadline at execution start; remove action count as product budget; `completed_deadline` partial result path; internal safety caps documented separately (§3.1, §3.3, §4) |
| Late candidates cannot be replayed | `SCENARIO_STEPS_MAX=160` silently stops recording; `MAX_CANDIDATE_FINDINGS=30` refuses new candidates; candidate replays first step prefix | Candidate-specific anchored replay traces/checkpoints; raise/decouple explicit safety caps; late-candidate >160-step regression test (§3.3, §3.4, §6) |
| Referee timeout and model timeout discard results | `REPLAY_WEB_RUN_TIMEOUT_MS` aborts `runAgent` with thrown error; manager skips referee/report and marks failed; manager referee timeout is `max(300s, maxSteps*5s)` not a verification budget | Single clock authority; graceful deadline return; ledger eager persistence; manager runs verification/report within reserve; explicit `completed_deadline` vs `failed`/`stopped`; no action-derived timeout (§3.1, §4, §5) |
| Benchmark infrastructure failures scored as agent zero | QA runner grades failed/stopped sessions as empty reports; compose digests are amd64-only on ARM; target manifest has no platform contract and target runtime has no retry/lease classification | Product manifest/platform preflight and override, typed failure taxonomy, bounded retry/cleanup receipts; QA harness excludes infra-invalid failures and records retry receipts; deadlines and setup fairness contract (§3.7, §5, §6) |
| Layout-heavy exploration; Metabase/Twenty zero hits | Capabilities derived from initial snapshot only; prompts/guidance push layout/viewport checks and repeated snapshots; no post-login route/data/query/workflow mission portfolio; slow hydration treated as findings | Post-login capability discovery; generic mission templates; functional/data/state priority bands; stability detector and never-settled path; layout checks last per route/state/viewport (§3.2, §3.3, §3.6) |
| High token/time usage with few useful checks | Every click/type/snapshot is a model round trip; no token/cost safety budget; no stall/no-yield bound | Macro actions expanded to primitive replayable steps; compact observations separate from evidence; token/cost safety budgets; documented stall/no-yield limits (§3.1, §3.3, §3.6, §4) |
| Production modes/artifacts incompatible | Existing claims/regressions/white-box/directions, `Finding`/`RefereeReport`/verdict projections, checkpoints/resume, and UI assume action budgets and confirmed/quarantined only | Versioned projections and status map; required claims/regressions prioritized; white-box arm isolation retained; checkpoint v2/deadline/resume migration; UI distinguishes confirmed vs unverified (§3.4, §4, §5) |
| Repeated benchmark analysis loses failures/coverage | Baseline summaries include failed sessions and stale `SCORES-ANALYSIS.md` only reflects partial runs; normalized formula not archived | Fixed QA protocol, failure exclusion/retry receipts, regenerated baseline and normalized comparisons as acceptance gates (§6) |

## 2. First principles

1. **Wall-clock time is the only user-facing budget.**
   A session receives a deadline, not an action quota. Every component
   observes the same monotonic clock and stops starting work when the deadline
   or its phase slice is reached. Action and memory limits remain internal
   safety bounds for process, browser, network and message sizes; they are not
   the reason a testing session ends.

2. **A candidate finding is an output, not a transient queue item.**
   Once the agent has observed and recorded a candidate with evidence, it must
   never disappear because a verifier timed out. Verification changes the
   candidate's confidence/status; it does not decide whether the candidate is
   reported. Rejected claims stay explicitly rejected with a reason.

3. **Exploration maximizes expected score per second, not actions.**
   The agent chooses the next mission, state transition, probe or verification
   attempt by expected information/severity gain divided by expected time cost.
   Coverage of areas, operations and transitions is explicit so work is spread
   across valuable behavior rather than drifting into repeated visual checks.

4. **Verification is fair, isolated and fail-open.**
   No single slow candidate may starve another candidate. Each attempt has a
   bounded slice and cancellation. Evidence triage cheaply rejects impossible
   claims and orders the queue, but confirmation always requires a
   policy-approved fresh-state replay. Remaining unverified candidates are
   still delivered with evidence and an explicit confidence state.

5. **Observation is cheaper than interaction loop overhead.**
   A browser action does not require a full model round trip. Persistent
   sessions, reusable action macros, compact state digests and stability-aware
   observation reduce seconds and tokens per useful check. Expensive model
   calls focus on ambiguity and high-value decisions.

6. **Harness reliability is separate from agent quality.**
   Target startup, platform emulation, health checks, daemon retries, snapshot
   restore and artifact flushing belong to the harness contract. A harness
   failure is classified and retried, never scored as an agent that found
   nothing.

7. **Every decision is observable and replayable.**
   Session artifacts record the deadline ledger, mission choices, coverage,
   time spent per phase, candidate lifecycle, verification slices, cancellation
   reasons and latency/token usage so regressions are diagnosable.

## 3. Architecture

```text
                   +-----------------------------+
                   | Session time kernel         |
                   | deadline, slices, reserves  |
                   +-------------+---------------+
                                 |
                   +-------------v---------------+
                   | Mission planner / portfolio |
                   | area charters, EV/time,     |
                   | coverage, state frontier    |
                   +------+---------------+------+
                          |               |
            +-------------v----+     +----v------------------+
            | Explorer workers |     | Verification scheduler|
            | observe/act/state|     | evidence triage,      |
            | candidate ledger|     | fresh replay workers, |
            +------+-----------+     | fair slices, cancel   |
                   |                 +----+------------------+
                   |                      |
                   +----------+-----------+
                              |
                    +---------v----------+
                    | Candidate ledger   |
                    | append-only states |
                    | evidence, oracle,  |
                    | confidence, status |
                    +---------+----------+
                              |
                    +---------v----------+
                    | Reporting / QA     |
                    | adapter: confirmed |
                    | + unverified,      |
                    | artifacts, limits  |
                    +--------------------+
```

### 3.1 Session time kernel

Owned by `src/core/time-budget.ts` (pure TypeScript, no Node imports) and
enforced by a runtime `SessionClock` injected into agent, manager, browser,
shell, target recovery and referee.

- One deadline authority: the manager creates the session clock at **execution
  start** (not enqueue), sets `deadlineAt = startedAt + T`, records whether
  provisioning/queue time is included according to the session contract, and
  passes the same clock to every component. Queue wait never silently consumes
  the execution budget.
- Normative schedule for total budget `T` (seconds, minimum supported `T=120s`):
  - `finalize = clamp(0.03*T, 10s, 90s)` (normative in both §3.1 and §4);
  - `verifyReserve = clamp(0.25*T, 60s, 15m)`, further bounded by
    `observedVerificationCost = pendingCandidates * measuredResetAndReplayCost`
    where measured cost is recorded per target; holdout/lending rules are in
    §4;
  - exploration deadline `D_explore = D - finalize - verifyReserve`;
  - internal session deadline `D_internal = D - finalize`;
  - external harness kill time `D_external = D + grace`, where `grace` is
    negotiated separately (default 30s) so Replay can flush artifacts and
    return gracefully before the harness kills the process.
- Every operation accepts a `DeadlineView { remainingMs(), sliceMs(max), signal }`.
  Each operation declares `minStartMs`; if remaining time is below it the
  operation is not started and returns `not_started_deadline` with reason.
- A late/expired async operation is cancelled via its abort signal and marked
  `cancelled_by_deadline`; it is never converted into a disproved candidate.
- Model turns have their own slice and timeout; token/cost safety budgets are
  tracked separately from wall-clock time (see §4).
- Time source is injectable for deterministic tests; runtime components use
  the injected clock rather than direct `Date.now`/`performance.now`.

### 3.2 Mission planner and portfolio

The old model had one generic discovery plan and then an endless heuristic
loop. Replace it with a portfolio of bounded **missions** derived from:

- the area brief and entry points;
- the software model (`capabilities`, `operations`, `views`, `roles`);
- invariants/probes from `src/core/invariants/`;
- prior observed states and coverage gaps;
- benchmark/user priorities (functional workflows first, then validation,
  persistence, roles, differential/error paths, visual/layout checks).

A mission is a small charter, for example:

- "authenticate and exercise the primary entity create → read → edit → delete
  flow, including reload persistence";
- "open query builder, apply filter, sort, paginate, compare counts and rows";
- "open settings/data model, create an object/field, save, reload, verify the
  change and clean up";
- "test workflow creation defaults and execution end to end";
- "test a role boundary / direct URL / forbidden action";
- "check responsive layout only after functional paths are stable."

Each mission records:

- expected value and estimated seconds;
- covered capabilities/transitions;
- prerequisite state (login, route, fixture);
- progress and yield (new states, invariant falsifications, candidates);
- remaining slice and cancel/return policy.

Scheduling uses bounded expected-value/time with exploration:
`score = expectedSeverityGain * novelty * uncertainty / estimatedSeconds`.
A simple bounded bandit/UCB or deterministic priority queue is sufficient; no
unbounded learning is required. When a mission yields no new state/candidate
within `stallSlice`, return budget to the portfolio.

Generic capability bootstrapping and mission templates:

- After login and hydration settles, perform bounded route/navigation/control
  discovery: headings, links, buttons, forms, tables, dialogs, tabs and visible
  mutations; observe network/API requests and schemas where black-box
  admissible. Capability nodes carry evidence, confidence and a source
  (`DOM`, `network`, `brief`, `invariant`, profile).
- Capability taxonomy includes operations (CRUD/submit/workflow), data/query
  (filter/sort/paginate/count), schema/data-model (entities/fields/relations),
  dashboards/views, settings/preferences, roles/permissions and responsive
  layout. These are generic archetypes, not fixture names.
- Mission templates are keyed by capability ids and requirements, e.g. a
  query capability produces filter/sort/paginate/count missions; a data-model
  capability produces create-field/save-reload/constraint missions; a workflow
  capability produces create-default-run/step-validation missions. Each
  mission declares prerequisites, setup, cleanup, expected value band
  (`functional/data/state > error/security > visual/layout`) and time slice.
- The default priority bands are explicit: required claims/regressions first;
  then stateful workflows and data/query/persistence/roles; then validation
  and error recovery; then layout/responsive checks per route and viewport
  after functional state is stable.
- For slow/hydrated apps (generic behavior): cache target auth state where
  fair, use the stability detector instead of repeated snapshots, treat
  transient loading/empty-shell observations as pending until settled, and
  cap repeated identical viewport/scroll checks to free time for stateful
  missions. These are examples of generic archetype behavior, not
  benchmark-specific rules; the same templates must be validated across clean
  and bug-injected apps of each archetype.

### 3.3 Explore kernel

Owned by `src/server/agent.ts` (loop) plus browser/runtime modules.

- The loop runs until the session/exploration deadline, not a max action
  counter. Each model turn and browser operation has a deadline slice.
- An internal high safety cap prevents runaway memory/process use, but it is
  documented as an operational guard (far above normal work) and not surfaced
  as the user's action budget.
- Observation is a compact, structured digest:
  - visible interactive elements with stable semantic identity;
  - route/title/viewport;
  - page stability state (loading, pending responses, hydration settled);
  - network/API mutations;
  - layout warnings only when stable;
  - relevant invariant/probe symbols.
- Action macros execute common deterministic sequences inside one turn:
  - `login(role)`, `create(entity, sample)`, `fill_and_submit(form)`,
    `reload_and_observe`, `filter_sort_query`, `navigate_and_settle`,
    `capture_candidate_evidence`.
  - Macros use checkpoints and can abort cleanly on deadline or unexpected
    state; the model receives the compressed result rather than one round trip
    per click/type/snapshot.
- State graph frontier, coverage ledger and visited-action dedupe guide the next
  action. Repeated identical snapshots or scroll/resize loops are penalized.
- Conversation/checkpoint memory is bounded by content size, not action count;
  old exchanges are compressed, not used to terminate the session.
- **Candidate-specific replay traces:** a single full-session scenario is no
  longer the source of truth. Each candidate records a replay anchor
  (checkpoint/state hash + bounded primitive step window) and the exact
  context needed to reach its failure; raw later steps are not silently
  truncated at `SCENARIO_STEPS_MAX`. Scenario overflow becomes an explicit
  compression/checkpoint event, never a wrong-prefix replay. Evidence artifacts
  are stored separately from model-readable compact observations.
- **Operational safety caps are explicit, versioned and high enough for 60m
  sessions** (e.g. candidate trace window by bytes/steps, ledger count,
  state-graph nodes, observations, checkpoint bytes, model-turn tokens/cost).
  They protect memory/privacy and must not terminate normal time-bounded work.
  Every cap has a test showing behavior above it (checkpoint/compression or
  typed limitation), not silent data loss.

### 3.4 Candidate ledger

Owned by `src/core/findings/ledger.ts` (pure) and persisted by server state.

```text
Candidate
  id, area, title, severity, expected, actual, occurrenceCount
  oracle: typed oracle/invariant reference
  replayAnchor: checkpoint/state hash + bounded primitive trace window
  evidence: steps, screenshots, snapshots, network/detector observations,
            timestamps, invariant evaluation (bounded by bytes/retention)
  status: proposed | verifying | confirmed | unverified | disproved | rejected
  confidence: confirmed | supported | hypothesis
  verification: attempts, slice ms, reason, last outcome
  dedupeKey: oracle signature + normalized behavior identity
```

Status contract (normative; all consumers project from this):

| Status | Meaning | Product projection | QA report projection |
| --- | --- | --- | --- |
| `proposed`/`verifying` | recorded, awaiting triage/replay | not in `findings`; in candidate ledger/UI | submitted as unverified only if deadline flushes |
| `confirmed` | policy-approved deterministic fresh replay (or explicit future policy exception) | `findings`; contributes to verdict/referee | submitted with confidence field/limitation |
| `unverified` | timeout/cancel/no fresh confirmation/deadline flush/blocked | separate candidate list, not `findings`; does not flip verdict to failed | submitted with confidence `unverified` and limitation reason |
| `disproved` | fresh oracle ran and contradicted the claim, or explicit known-invalid match | rejected candidate list; never regression | not submitted as confirmed; recorded in audit |
| `rejected` | invalid input/forbidden provenance/duplicate policy | rejected candidate list; duplicate occurrences counted once | duplicate claims collapsed; occurrence count recorded |

- `propose_finding` appends; it never removes an earlier candidate.
- Timeouts/cancellations/deadline flushes produce `unverified`, never `rejected`.
- `recordScenarioStep` overflow cannot truncate candidate replay: each candidate
  has an explicit anchor/window; legacy `finish` findings without typed oracle
  are recorded as `unverified` (or `rejected` only for policy/input violation)
  and never treated as confirmed.
- Triage may reject impossible claims or prioritize replay, but **promotion to
  confirmed requires a policy-approved deterministic fresh replay** under the
  existing provenance/confidence rules (contracts/trace/falsified invariants
  need deterministic confirmation; supported invariants follow the same policy
  table). Any future evidence-only confirmation exception must be a named
  policy with an explicit allowlist and tests.
- Duplicate occurrences update `occurrenceCount` and are not submitted as
  separate QA findings.
- Ledger writes are append-only JSONL transitions persisted eagerly on every
  state change (not only in `finally`); finalization flushes pending states.
- Product and QA adapter projection tables are versioned; `Finding` remains
  confirmed-only and `RefereeReport.candidates` records all outcomes without
  changing verdict semantics unexpectedly.

### 3.5 Verification scheduler

Owned by `src/verifier/referee.ts` plus a bounded worker/lease service in the
server runtime.

**Target ownership and lease contract (blocking prerequisite):**

```text
VerificationTargetProvider
  capabilities(): { isolatedClone: boolean; postExplorationReset: boolean }
  acquireLease(deadline, purpose): Promise<TargetLease>
  releaseLease(lease, outcome): Promise<void>
```

Supported modes:

1. **`isolated-clone`**: verifier obtains a separate target instance with its
   own Compose project/container/port/volumes/seed state. Required for
   concurrent verification. Only advertised when the target runtime proves
   snapshots/clones/seed restore work (Dockerfile snapshots; Compose clone
   support is not assumed).
2. **`post-exploration-sequential`**: verification starts only after all
   explorer work stops; the session target may then be reset between attempts.
   This is the only supported mode for current Compose fixtures.
3. **Forbidden:** resetting or cloning over an active explorer target, or
   replaying on the same pooled instance while an explorer is attached.
   No portable reset fallback exists for unsupported targets; if `acquireLease`
   cannot satisfy a fresh target within its overhead slice, pending candidates
   become `unverified` with an infra/limitation reason.

**Scheduling and cancellation contract:**

- Verification queue is priority ordered by severity, expected value,
  provenance/confidence and measured replay cost; required claims/regressions
  run before exploratory candidates.
- Every attempt gets `slice = min(attemptCap, remainingVerify /
  max(1, pendingHighPriorityCandidates))`; reset/seed/launch overhead is
  charged to the attempt and measured per target. A single slow candidate
  cannot starve others.
- Every browser/shell/target operation accepts `DeadlineView` and an
  `AbortSignal`; effective timeout is `min(sliceRemaining, operationMax)`.
  Each attempt owns a fresh browser context/worker (or isolated target/browser)
  with out-of-band `dispose()`, never queued behind a stuck operation and never
  using the process-wide shared browser of another session.
- Target reset/re-provision is abortable and bounded; interrupted reset leaves
  an explicit `reset_interrupted` state and cleanup sweep; partial Compose
  projects/ports/volumes/processes/contexts are reclaimed. Leak tests are
  mandatory.
- Retry only when policy/budget allows and first attempt was blocked by a
  transient classified error (or retry placement policy), using a fresh slice;
  retries do not extend a candidate past its fair share.

**Two-tier verification:**

1. **Evidence triage (fast)**: inspect captured steps, snapshots, network,
   detectors and invariant evaluations to reject impossible claims, prioritize
   queue and detect duplicates. Triage cannot promote to confirmed.
2. **Fresh replay (authoritative)**: policy-approved fresh-state replay under
   the existing confirmation table. A completed replay whose oracle does not
   fire is `disproved`; timeout/blocked/error/cancel is `unverified` with exact
   reason.

- Confirmation criteria are the invariant-model policy table: contracts,
  trace hypotheses and falsified invariants require deterministic fresh
  confirmation (both attempts reproduce where the policy requires
  determinism); supported invariants follow their policy without weakening
  confirmation; unverified remain separate candidates.
- `RefereeReport` and artifact schema versions add ledger statuses/limitations;
  `Finding` remains confirmed-only. A deadline flush reports all remaining
  candidates as `unverified` with reasons, never drops them.

### 3.6 Browser runtime and stability

Owned by `src/server/browser.ts` / browser worker modules.

- Persistent browser context/worker per explorer or verifier; cookies/storage
  state reuse where safe, with explicit reset for verification.
- All waits are deadline-aware and accept `DeadlineView`. Replace fixed sleeps
  with a stability detector: DOM content ready, pending fetch/xhr completed or
  bounded, visible content changed then stable for a quiet window, loading
  indicators gone or explicit error state, with numeric `quietMs`,
  `settleDeadline` and an explicit `never_settled` observation path.
- `never_settled` is reportable (stuck loading/spinner) and does not suppress
  persistent layout bugs; stable-state and stuck-state checks are both
  available. Layout warnings are evidence, not automatically top findings.
- Every browser/shell operation exposes cancellation and timeout; per-attempt
  contexts are owned by their worker and disposed out-of-band. Evidence capture
  occurs on candidate/anomaly and persists before any deadline abort.
- Explicit route/action budget is not enforced; repeated no-op observations are
  detected by state fingerprinting and trigger a different mission or macro.
- Capture evidence on candidate creation/anomaly (screenshot, DOM excerpt,
  network record) rather than screenshotting every no-op step unless needed.
- Bounded snapshots/responses/caches remain, but bounds protect memory and
  privacy; the scheduler terminates work by deadline.

### 3.7 Environment, platform and benchmark harness

Ownership is split explicitly:

**Replay product target/model runtime owns:**

- `TargetPlatform`/manifest compose override contract: explicit per-service
  platform or default emulation policy, host-arch/image-arch preflight,
  explicit failure `platform_incompatible` with receipt. A global env hack is
  not the product contract. Compose override must be per-service and must not
  slow native images unnecessarily.
- Typed target failure taxonomy: `target_provision_failure`,
  `platform_incompatible`, `target_reset_failure`, `browser_failure`,
  `model_provider_failure`, `quota_or_auth_failure`, `agent_timeout`,
  `agent_error`. Retry only classified transient target infra failures
  (bounded attempts, backoff+jitter, total deadline); auth/quota fail fast;
  cleanup partial projects/ports/volumes before retry; record attempt receipts.
- Target lifecycle lease/reset/cleanup and snapshot/clone capability reporting.
- Model runtime retries/timeouts and quota classification.

**QA Bench harness owns:**

- Fixture mapping/job scheduling/concurrency and bounded infra retry policy
  receipts; platform contract uses the same product manifest contract.
- Exclusion/retry policy: failed/infra-invalid sessions with no valid agent
  result are excluded from agent-quality aggregates and recorded with failure
  classification/retry receipts, never graded as zero-finding agent reports.
  A session that completed with deadline-partial evidence is included as an
  agent result with partial metadata.
- Explicit deadline passed at execution start, no action-count input as the
  user budget; wait through `D_internal` plus negotiated grace; report all
  confirmed + unverified candidates with confidence/limitations per adapter
  schema; aggregate only successful agent-result runs and publish denominator.
- Setup fairness: target build/seed/harness setup outside clock; in-app login,
  navigation, hydration and verification inside clock. Pre-authentication
  shortcuts must be identical across all benchmarked agents or not used.

**Benchmark adapter reporting:** map ledger statuses to QA report schema
without incompatible extensions: `confirmed` and `unverified` appear as bugs
with limitations/confidence encoded in the report’s supported fields; duplicates
collapse; >30 candidates use deterministic priority (confirmed first, then
severity/evidence) and record omitted count in limitations. The chosen policy
is part of benchmark config and compared separately.

## 4. Normative time-budget schedule

For total session budget `T` (minimum 120s; configurable per session/benchmark):

- `finalize = clamp(0.03*T, 10s, 90s)`
- `verifyReserve = clamp(0.25*T, 60s, 15m)`, with measured-cost floor:
  `verifyReserve = max(verifyReserve, min(0.35*T, pending * measuredAttemptCost))`
  (measured attempt cost includes target reset/seed/launch + replay).
- `exploreDeadline = D - finalize - verifyReserve`
- In post-exploration sequential verification mode, the verification reserve is
  held and never loaned to exploration; borrowing applies only when isolated
  concurrent verification is available and unused reserve is known.
- `internalDeadline = D - finalize`
- `externalKill = D + 30s` negotiated with harness; Replay must finish/report
  before `internalDeadline` and leave artifacts durable.

Phases: target build/seed/harness setup outside agent clock; execution clock
starts when the session's browser/target is ready for the agent (or at
benchmark contract boundary), and includes in-app login/hydration,
exploration, verification and finalization. Queue wait is separate and not
charged.

Time ledger rules:

- Holds are explicit (`reserve`, `spent`, `borrowed`). Verification reserve is
  only loaned to exploration up to `verifyReserve - minimumHoldForKnownCandidates`
  (minimum hold = `knownPending * measuredAttemptCost`, capped at 35%T);
  late candidates may be `unverified`, never skipped/dropped. No double-spend.
- Before starting any operation check `remaining >= minStartMs`; minima are
  declared per operation (navigation/action/reset/model turn) and
  `not_started_deadline` reasons are persisted.
- `agentStepLimit`/action counters remain internal process-safety guards only;
  they do not end a session. `maxSteps` is optional compatibility input; remove
  default 40-step truncation and direction-budget multiplication from normal
  explore sessions. Group/direction rule: a requested group has one explicit
  time budget shared by its sessions (planner declares split); queued sessions
  do not start their clock until execution begins.
- Deadline return path: `runAgent` returns a partial `AgentResult` with ledger,
  scenario/checkpoints, observations, deadlineReached flag; session terminal
  status `completed_deadline` is a valid agent result, distinct from
  `failed`/`stopped`. Manager still runs allowed verification/reporting inside
  reserve and flushes ledger; `failed` is reserved for real errors.
- Token/cost safety: per-session optional `maxTokens`/`maxCostUsd`, per-turn
  timeout, max consecutive no-yield turns/missions (`stallSlice` numeric).
  Reaching token/cost cap stops new exploration cleanly and flushes ledger;
  artifact records tokens/min and cost per session.

`T=30m` example: finalize 54s, verify reserve 450s (7.5m), exploration target
~23.6m plus returned loaned time. `T=60m`: finalize 90s, verify reserve 900s
(15m), exploration ~43.5m plus loaned time. If measured reset/replay cost is
too high, reserve grows up to 35%T and exploration shrinks predictably.

## 5. Module, migration and compatibility map

- `src/core/time-budget.ts`: pure deadline/slice/reserve arithmetic,
  `DeadlineView`, phase ledger and fake clock.
- `src/core/findings/ledger.ts`: event-sourced candidate ledger, statuses,
  duplicate occurrence counts, projection functions and bounds.
- `src/core/portfolio.ts`: generic capability/mission contracts, priority
  bands, prerequisite/cleanup scheduling, coverage/stall ledger.
- `src/core/invariants/*`: oracle/template layer retained; extend model
  capability contracts (post-login views/routes/forms/tables/query/schema/
  dashboard/workflow/roles) rather than leaving it initial-snapshot-only.
- `src/server/agent.ts`: deadline loop, macro primitives expansion, compact
  observations with evidence persistence, token/cost guards, candidate ledger;
  remove max-step termination/default and session wall-clock timer path.
- `src/server/manager.ts`: execution-start clock, session status
  `completed_deadline`, verification lease/reserve scheduling, claims/
  regressions/white-box/direction integration, ledger projections/artifacts,
  eager persistence, schema versioning.
- `src/server/browser.ts` + browser/shell contracts: `DeadlineView` on all
  operations, own per-attempt context/worker cancellation/dispose, stability
  detector, evidence capture, target cleanup. No global browser close for
  per-attempt cancellation.
- `src/verifier/referee.ts`: two-tier triage-only + policy confirmation, fair
  slices, abortable reset/replay, lease provider, failure taxonomy, statuses.
- `src/target.ts` + manifest: platform/preflight/retry/lease/snapshot-clone
  capability; classified failures/receipts.
- `src/server/runtime-api.ts`, `src/web-cli.ts`, `src/server/types.ts`:
  `timeBudgetMs`, optional compatibility `maxSteps`, `completed_deadline`,
  candidate report sections, ledger/provenance/time budget artifacts.
- `web/`: time budget/phase slices, candidate statuses/evidence/limitations,
  never display unverified as confirmed; no regression export from unverified.
- QA runner: product platform contract, infra exclusions/retries/receipts,
  deadline/grace, candidate reporting policy, report schema fields/limitations,
  fixed protocol; no fixture-specific templates or benchmark rules in default
  profile.
- Session schema versioning: `AgentCheckpoint` v2 includes ledger snapshot,
  mission coverage, deadline origin/remaining and verification queue; restart
  policy: downtime counts unless configured paused; old v1 checkpoints migrate
  with candidate ledger initialized and deadline re-anchored per documented
  rule. Existing `scenario.json`/`report.json`/regressions remain readable;
  candidates are versioned projections.

## 6. Validation and benchmark plan

1. **Unit/property tests**
   - fake-clock deadline/slice math across 2m/30m/60m, monotonic expiry,
     reserve borrowing/no double-spend, minimum starts, small-T rejection;
   - ledger transition/legal matrix, never-drop invariant, duplicate
     occurrence semantics, projection to Finding/RefereeReport/QA report;
   - confirmation-policy gate: triage cannot confirm; timeout/cancel unverified;
     no-oracle replay disproved vs unverified distinction;
   - fair verification scheduler: slow candidate/attempt cannot starve others;
   - macro expansion to replayable primitive steps; partial failure/cancel
     records exact prefix; no auto-retry mutations.
2. **Integration/chaos tests**
   - hang page action, shell command, browser launch, model turn and target
     reset; assert slice boundary, out-of-band dispose, no leaked
     contexts/processes/ports/targets, reset recovery;
   - concurrent verifier lease isolation: separate compose project/port/volume,
     explorer state cannot be reset/observed by verifier; unsupported target
     falls back to post-exploration sequential;
   - long session >500 steps, >160 scenario steps, >30 candidates: late
     candidate replay uses its anchored trace, not first 160 steps; ledger
     persists all; evidence/checkpoint bounded;
   - slow/polling app: never_settled path, no transient layout false candidate,
     persistent layout bug still captured;
   - deadline mid-agent/mid-macro/mid-verification flushes ledger and returns
     completed_deadline; QA runner does not grade infra-failed session as zero;
   - platform mismatch/preflight/daemon crash/seed failure/retry cleanup;
   - resume/checkpoint v1 migration and deadline semantics;
   - clean archetype suite across content/CRUD, forms/workflows, query/
     analytics, commerce, project management, auth/admin (including clean
     apps) to prevent benchmark-specific mission overfitting.
3. **QA Bench rerun protocol (after design implementation)**
   - fixed branch revision + `REPLAY_ROOT`, local hardware/concurrency/model
     recorded; default profile vs tuned profile hash recorded separately;
   - 30m/60m budgets, no external maxSteps as budget, platform emulation and
     bounded infra retry policy recorded; setup time excluded/included per
     contract and same for comparable agents;
   - aggregate only valid agent-result runs (completed + completed_deadline);
     report infra-excluded count/reasons/retry receipts; report submitted
     confirmed/unverified candidate policy;
   - metrics: matched bugs/recall, precision/known-invalid rate, score,
     time-to-first-finding, time utilization, confirmation rate, candidate
     yield/action/time, data/query vs layout finding mix, Metabase/Twenty
     nonzero hits, failures.
   - Acceptance gates: no confirmed-disappearance (candidate loss due budget);
     candidate skip rate below 5%; ≥95% earned time utilization on 60m;
     zero infra failures graded as zero; area coverage ≥80% with stable
     archetype suites; then iterative score gates toward Codex (207) and Mo
     (588.7). Normalized baseline formula and regenerated baseline required
     before comparing.

## 7. Risks and tradeoffs

- Reporting all unverified candidates can lower precision through
  known-invalid claims; confidence/priority and fast evidence triage must
  preserve precision while never dropping candidates.
- Parallel verification needs isolated target capacity; local Docker resources
  may force sequential replay with fair slices.
- Time-budget control requires reliable clock authority and cancellation in
  every browser/network operation; blocked Playwright calls must not outlive
  their deadline.
- Macro actions reduce model round trips but can hide intermediate state;
  checkpoints, validation after each macro step and replayable traces are
  required.
- Removing action caps may increase token/CPU cost; cost metrics and per-slice
  yields must make budget allocation observable.
- Benchmark speed depends on host latency; infrastructure classification and
  timing artifacts prevent conflating slow hardware with agent failure.
- Explicit safety/cost bounds remain: token/cost budgets, model-turn timeout,
  stall/no-yield limits, process/browser/artifact memory bounds, lease/worker
  concurrency pools and cleanup sweeps.
- Triage-cost uncertainty: evidence triage only prioritizes/rejects impossible
  claims; confirmation policy remains the invariant-model provenance table.
- No fixture-specific or benchmark-shaped mission templates in default
  profiles; all examples are generic capability archetypes validated on clean
  apps.

## 8. Decisions resolved after review

- Verification concurrency: isolated target leases only where target runtime
  advertises clone/snapshot support; otherwise post-exploration sequential.
  Resetting a target with an active explorer or other session is forbidden.
- Default reserve split: 25% verification, 3% finalization, reserve grows from
  measured attempt cost up to 35% for slow reset/replay targets; borrowing is
  bounded and cannot double-spend.
- QA candidate policy: submit confirmed and evidence-backed unverified
  candidates, never unverified as confirmed; collapse duplicate occurrences;
  deterministic priority for >30 candidates; confidence/limitations recorded in
  supported report fields. Triage never promotes.
- First macros: login-and-settle, snapshot+settle, fill_form_and_submit,
  reload_and_observe, filter_sort_paginate, create_and_verify with explicit
  primitive expansion, cleanup and abort semantics. More macros only after
  replay/evidence tests pass.
- Layout checks: function/state/role/data missions first; layout checks per
  route/state/viewport after stable state, plus stuck-loading/layout evidence
  paths so persistent responsive bugs are not hidden.
- Unresolved decisions are tracked as implementation tickets with measurable
  acceptance criteria, not left implicit in prose.

## 9. Implementation map

- `src/core/time-budget.ts`: session schedule math, deadline views, fair
  verification slices and the `SessionTimeLedger` no-double-spend ledger.
- `src/core/findings/ledger.ts`: append-only candidate ledger, status
  transitions, duplicate occurrence counts, deadline flushing and bounded
  confirmed-first reporting projections.
- `src/core/portfolio.ts`: generic capability discovery, capability taxonomy,
  priority-band mission templates, prerequisite scheduling, stall handling and
  portfolio coverage.
- `src/server/agent.ts`: wall-clock exploration loop, candidate-specific replay
  anchors and trace hashes, v2 checkpoints with deadline and ledger migration,
  token/cost safety caps, replayable macros, mission tools, compact evidence
  separation and stability notices.
- `src/server/manager.ts`: execution-start clock, per-session and group budget
  allocation, explorer shutdown before verification, target lease handoff,
  ledger/timeline/mission artifacts, `completed_deadline` results and failure
  classification.
- `src/server/browser.ts`, `src/verifier/contracts.ts` and
  `src/verifier/browser-lock.ts`: deadline-capped browser/shell calls,
  out-of-band cancellation, dedicated verification browser contexts, stability
  detection with never-settled reporting and bounded network path observation.
- `src/verifier/referee.ts`, `src/verifier/target-lease.ts` and
  `src/verifier/findings.ts`: triage-only evidence checks, fair per-candidate
  slices, abortable reset and replay, explorer-attached guard, explicit
  sequential target leases, unverified/disproved/rejected outcomes and
  candidate replay windows beyond 160 steps.
- `src/manifest.ts`, `src/target.ts` and `src/errors.ts`: platform policy and
  per-service compose overrides, platform preflight, typed failure taxonomy,
  bounded transient retries with runtime receipts and abortable reset
  propagation.
- `src/server/store.ts`, `src/server/types.ts`, `src/web-cli.ts`, `web/`:
  JSONL ledger persistence, v2 artifact and report schemas,
  `completed_deadline` status, time-budget request/CLI flags, timeline/ledger
  links and unverified candidate presentation.
- `qa-bench-local/src/local/run-replay.ts`: wall-clock session budgets,
  platform environment, `completed_deadline` inclusion, ledger-backed
  confirmed/unverified reporting, infra-failure exclusion and retry receipts.
