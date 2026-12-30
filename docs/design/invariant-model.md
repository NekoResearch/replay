# Invariant model and shared core library

Status: implemented. This document is the final design for replacing the
static black-box heuristic list with a per-target invariant model shared by
black-box and white-box verification.

## 1. Summary

Replay should not carry one universal list of bug heuristics. Business rules
such as "labels are unique" or "cart total equals line items" are domain
contracts, not universal software properties. A fixed list also biases every
target toward one application shape and duplicates prose across the server and
discovery code.

Instead, Replay will build a `SoftwareModel` for each target session and derive
an explicit set of `Invariant` records from that model. Each invariant records
where it came from, how confident we are, how it applies, how to probe it, and
how to evaluate it. Black-box and white-box sessions share the same model,
template library, invariant schema, probe planner, evaluator, referee and
evidence store. They differ only in admissible evidence and provenance.

The shared logic lives in the existing `src/core/` layer as a cohesive
`src/core/invariants/` library. The server, verifier, discovery adapter, planner
and tests consume it. No server, browser, Docker or model runtime logic is
allowed inside the shared core.

## 2. Problem with the current heuristic block

The QA Bench autoresearch experiments added useful discovery pressure, but the
current implementation has structural problems:

- `DISCOVERY_INVARIANTS`, `DISCOVERY_ORACLE_LIBRARY`, discovery prompt lines and
  the boundary-case paragraph are separate prose sources.
- The boundary paragraph is duplicated in `src/server/agent.ts` and
  `src/core/discovery.ts` with slightly different wording.
- The same responsive widths appear in the system prompt, resize tool
  description, responsive checklist, responsive prompt and oracle description.
- The list is always injected, including white-box sessions where source and
  diff evidence should drive risk.
- The list was informed by one fixture area's bugs and does not encode
  applicability or evidence.
- The planner cannot reason about invariant coverage, provenance, confidence or
  custom project contracts because the rules are only strings.

The problem is not that the examples are wrong. Many are sensible QA probes in
the right context. The problem is that they are presented as a universal list
instead of instantiated, validated, target-specific invariants.

## 3. What the research says

### 3.1 No universal finite oracle list

The oracle problem literature distinguishes specified, derived, implicit and
human/residual oracles (Barr et al., 2015). Implicit oracles such as crashes,
unresponsive applications and malformed output apply broadly, but are
context-sensitive. Implicit business invariants are not universal.

Replay therefore needs a small universal implicit layer plus a per-target
derivation layer.

### 3.2 Template-based invariant inference

Daikon (Ernst et al., 2001) generates candidate invariants from a large library
of parameterized templates, observes execution traces, and removes candidates
falsified by any trace. Its strength is the separation between a broad template
language and per-program instantiation. Its limits are that unrepresented
relations are missed and coincidental trace invariants can be false positives.

Replay should adopt the template-language approach, but track provenance and
validate candidates before they can become bug oracles.

### 3.3 Property-based and model-based testing

Property-based testing separates properties from input generation and shrinks
failing counterexamples. Common property shapes include invariants, round-trip,
idempotence, commutativity and reference-model comparison. Stateful testing
generates command sequences with preconditions, executes them against the real
system and a simple model, and checks postconditions and invariants after each
step.

Replay invariants must be executable and probe-generating, not prose
descriptions.

### 3.4 Metamorphic relations

Metamorphic testing verifies relations across executions when exact outputs are
hard to specify. Reusable patterns include input transformations and
query-based patterns from relational algebra: filtering, ordering, pagination,
counts, projection, permutation and inclusion.

These patterns apply to any target whose capabilities include lists, queries,
filters, sorters or pagination. Applicability comes from capabilities, not the
application domain.

### 3.5 Web state models and implicit oracles

Crawljax and Ajax invariant work infer a state-flow graph from DOM state changes
and check DOM-tree and state-flow invariants. TESTAR explores the GUI and
checks implicit oracles such as crash, freeze and suspicious titles, with
application-specific oracles added incrementally. Bombadil checks linear
temporal logic properties over browser states with only four generic runtime
defaults and user-supplied domain properties. State-object and statechart
approaches attach self-checks to states and postconditions to transitions.

Replay needs state and transition self-checks plus temporal operators such as
`always`, `eventually`, `next` and `within`.

### 3.6 Recent LLM web-testing work

WebTestPilot symbolizes critical GUI elements into typed variables and compiles
natural-language requirements into preconditions and postconditions over those
symbols. SPINACH derives user-facing behavioral concepts and properties for
property-based testing. WebRISE compiles requirements into interaction contract
graphs. Spec-Driven PBT derives semantic invariants from specifications before
looking at implementation. Temac and ResTest use state graphs to find uncovered
functionality. WebProber and code-driven testing agents show the value of
autonomous exploration, but also the risk of ungrounded findings without clear
oracles.

Replay needs symbolization, explicit requirements, a state/contract graph and
specification-first invariants.

### 3.7 Schema and trace dual validation

AGORA/AGORA+ instrument API schemas into Daikon-style invariant detection.
MINES infers schema-level API invariants and validates against logs. RBCTest
mines response constraints from API specifications with confirmation. DualMine
combines specification-derived and runtime-derived constraints with asymmetric
validation. Schemathesis derives generators and structural/semantic properties
from OpenAPI.

Replay should cross-check specification-derived and trace-derived candidates
instead of trusting either alone.

## 4. Goals and non-goals

### Goals

- Build an inspectable target model for every session.
- Derive a large, dynamic set of candidate invariants from that model.
- Support both black-box and white-box without leaking source into black-box.
- Replace fixed prose heuristics with typed template instantiation and
  rendering.
- Support custom project contracts, observable extractors, template packs and
  project profiles.
- Keep typed oracles, fresh-state referee reproduction, evidence hashing and
  counterexample shrinking.
- Make coverage, confidence and provenance visible in artifacts and UI.
- Extract all shared invariant, profile, template and probe logic into the
  existing `src/core/` library.

### Non-goals

- Claiming every discovered regularity is a bug.
- Giving black-box sessions source-derived oracles.
- Letting project profiles or custom checks bypass fresh confirmation.
- Dropping support for existing typed oracles and verification profiles.
- Turning Replay into a domain-specific test suite for one application.

## 5. Core domain model

All types below belong in the shared core library.

### 5.1 Software model

`SoftwareModel` describes the target in domain nouns and is independent of any
specific application.

- `TargetProfile`: project identity, public metadata, modes, locales, viewport
  presets, roles and available observation sources.
- `Entity`: concept with identity, fields, lifecycle and relations.
- `Field`: type, format, bounds, requiredness, defaults, normalization,
  uniqueness hints and observed sample shapes.
- `Operation`: create, read, update, delete, submit, approve, assign, filter,
  sort, paginate, import, export, login, invite, archive and similar actions.
- `State`: named observable configuration with a self-check predicate.
- `Transition`: action with preconditions, effects and postconditions.
- `Role`: actor identity, visibility and authorization scope.
- `View`: route, controls, query parameters, responsive condition and layout
  areas.
- `Capability`: a machine-checkable statement that the target exposes an
  operation, control type, query feature, role behavior, schema, API surface or
  responsive requirement.
- `Symbol`: typed observed value such as a field value, row collection, count,
  total, label, state flag, timestamp or geometry rectangle.

The model records provenance per element: brief, schema, DOM semantics, network
observation, source, diff, database, trace, profile or inferred.

### 5.2 Invariant

An `Invariant` is a typed, executable, applicability-gated relation.

```text
Invariant
  id                 stable bounded id
  kind               universal_runtime | contract | schema | field |
                     collection | operation | transition | temporal |
                     metamorphic | differential | role_security |
                     visual_layout | inferred_observed
  scope               global | entity | field | operation | transition |
                     query | role | view | viewport
  statement           typed predicate / template instance / temporal formula
  applies_when        predicate over model capabilities and symbols
  provenance          brief | schema | source | diff | DOM | network |
                     trace | differential | profile | user_contract |
                     template_pack
  confidence          confirmed | supported | hypothesis
  validation_status   untested | planned | held | falsified | quarantined
  arm_visibility      black-box | white-box | both
  probe               bounded strategy and input requirements
  oracle              typed evaluator reference
  cost                estimated action and token budget
  version             template and profile revision
```

Provenance is part of the type, not metadata afterthought. The policy layer
decides which provenance is admissible in each arm.

### 5.3 Invariant templates

Templates are parameterized relation shapes. They carry parameters, required
capabilities, probe generators, shrink hints and evaluators.

Initial packs:

- **Implicit runtime**: uncaught exception, page error, unexpected 4xx/5xx,
  blank shell, stuck loading, unresponsive interaction.
- **Field and scalar**: domain, range, format, required, default, normalization,
  equality, uniqueness, monotonicity, finite sets, upper and lower bounds.
- **Collection and query**: count equals visible rows, membership, exclusion,
  uniqueness, ordering, filter subset, conjunction narrowing, sort permutation,
  pagination partition, page-size limits, reload stability.
- **Operation and transition**: create appears, edit reflects change, delete
  disappears, read matches write, inverse operation restores state, stale
  record rejected, repeat submit is idempotent, stale dialog handled.
- **Temporal**: `always`, `eventually`, `next`, `within`, implication between
  states, loading resolves, error clears or remains actionable, validation
  preserves input.
- **Metamorphic**: input permutation, inclusion/exclusion, ordering, filtering,
  pagination, rename propagation, duplicate submit, role difference, mode
  parity, API/UI agreement.
- **Differential**: base versus head, role versus role, list versus detail,
  summary count versus rows, API versus rendered state.
- **Role and security**: protected route requires auth, role visibility,
  operation permission, direct URL boundary, cross-tenant boundary when roles
  or tenant identity exist.
- **Visual and layout**: element within viewport, no unintentional overlap,
  essential text not clipped, accessibility role/label present, responsive
  property when requested or declared.

Template packs are data and pure functions. They do not access browser, server,
network or filesystem directly.

### 5.4 Provenance and confidence policy

The shared policy module decides admissibility and how evidence can promote or
demote an invariant.

| Provenance | Black-box admissible | White-box admissible | Default confidence |
| --- | --- | --- | --- |
| Explicit brief or user contract | Yes | Yes | Confirmed contract |
| External schema or protocol | Yes | Yes | Supported or confirmed |
| Universal runtime | Yes | Yes | Implicit anomaly |
| DOM semantics / affordance | Yes | Yes | Candidate contract |
| Observed trace | Yes, as hypothesis | Yes, as hypothesis | Hypothesis or baseline |
| Metamorphic relation plus capability | Yes | Yes | Supported relation |
| Source, diff, code contract | No | Yes | Supported, or confirmed with spec |
| Database or private state | No | Yes | Supported or confirmed |
| Profile contract or extractor | Yes, if observable-only | Yes | Profile-declared |

Rules:

- Source-derived provenance in a black-box session is rejected at the model
  boundary, not only hidden from the prompt.
- Trace-only invariants cannot produce findings without fresh confirmation or a
  second independent source.
- A user-supplied contract is strong evidence, but still needs a deterministic
  fresh reproduction.
- An invariant derived solely from the implementation's current behavior is
  always a hypothesis, never a confirmed oracle.
- Missing symbols or extractors produce `unverifiable`, not failed.

## 6. Dual-lens pipelines

### 6.1 Shared observation layer

The server produces typed observations consumed by the core evaluator:

- UI state: DOM, ARIA roles and labels, values, dialogs, tables, lists, filter
  and sort controls, pagination, viewport and layout geometry.
- Network and API: routes, methods, statuses, headers, JSON bodies, schemas,
  redirects, cookies, session state.
- State graph: page identity, actions, enabled conditions, transitions,
  reload/back behavior.
- Role identity: current user and visible role-specific controls.
- Optional white-box data plane: shell/API/DB observations when the target
  exposes them.

The observation layer records typed symbols. Invariant evaluation never parses
free prose when a typed symbol can be extracted.

### 6.2 Black-box derivation

Black-box has no repository, no diff and no source reads. Its evidence:

1. Universal runtime properties.
2. Brief and acceptance criteria.
3. DOM and accessibility affordances.
4. Runtime-visible network and API schemas.
5. Capability-instantiated metamorphic relations.
6. Dynamic trace inference from observed executions.
7. Project-profile contracts and observable extractors.

Black-box extraction works from observed capabilities: if a filter exists, the
query-relation template can instantiate; if a field is required, the field
contract template can instantiate; if roles exist, role-difference relations can
instantiate; if no uniqueness evidence exists, the model does not invent one.

### 6.3 White-box derivation

White-box receives the repository, diff, types, tests, migrations, schemas and
source context. Its evidence:

1. Specification and requirements first.
2. Diff impact map and changed behavior.
3. Source contracts at API, validation, domain, DB, role, mode and async
   boundaries.
4. Branch, path, bound, enum and error conditions as probe seeds.
5. Coverage gaps between source paths and observed runtime paths.
6. Differential base/head and mode/role contracts.
7. Project-profile contracts and extractors plus source extractors.

White-box must not copy implementation behavior into an invariant without
intent evidence. Spec-Driven PBT ordering applies: express the intended
property first, then use implementation details to find falsifying inputs.

### 6.4 Cross-lens rules

- Both arms emit invariants in the same schema and use the same evaluator,
  planner, probe executor, referee and evidence store.
- A runtime observation can confirm or refute a source-derived contract.
- Source-derived invariants never enter black-box prompts or artifacts.
- In product workflows that run both arms, findings may be linked after both
  sessions finish, preserving independent arm provenance.
- A contradiction between explicit source intent and runtime behavior is a
  high-confidence finding.
- Trace-only regularities remain hypotheses in both arms until validated.

## 7. Black-box extension and project tuning

Black-box is not limited to built-in templates. Extensibility stays observable
and outside source code.

### 7.1 Four extension layers

1. **Black-box contracts**: requirements, product rules, acceptance criteria and
   user-provided invariants. Provenance is `user_contract` or `external_spec`.
2. **Observable extractors**: declarative mappings from DOM selectors, ARIA
   roles, labels, URLs, network paths, JSON pointers, headers, storage keys and
   geometry to typed symbols.
3. **Template packs**: versioned relation shapes with capability requirements,
   parameter schemas, probe generators and evaluators. Built-in packs plus
   domain packs.
4. **Concrete custom checks**: invariants composed from templates, extractors
   and typed expressions, supplied through profile metadata, CLI, API or UI.

Example contract:

```yaml
id: cart-total-matches-items
kind: data_relation
provenance: user_contract
applies_when:
  capability: cart
symbols:
  cart.total:
    from: dom
    selector: "[data-testid=cart-total]"
    type: money
  cart.rows:
    from: dom
    selector: "[data-testid=cart-row]"
    type: collection
    fields:
      price: { from: dom, selector: "[data-price]", type: money }
      quantity: { from: dom, selector: "[data-quantity]", type: integer }
statement: "cart.total == sum(cart.rows, row => row.price * row.quantity)"
probe:
  navigate: /cart
  actions: [{ snapshot: {} }]
oracle:
  compare: numeric_equals
  tolerance: 0.01
```

### 7.2 Project profile

A project profile is versioned, bounded, schema-validated configuration that
tunes the black-box model for a project without source access.

Profile sections:

- scope, entry points, ignored routes, destructive-action guardrails, locales,
  timezones and viewports;
- roles, credential environment references and expected role capabilities;
- domain priors: entity and field names, formats, units and data packs;
- contracts: explicit project invariants;
- extractors: observable symbol mappings only for black-box;
- template packs: enabled packs, priorities and confirmation policy;
- exploration policy: action weights, breadth/depth, risk weights, budgets,
  stop conditions, shrink and retry policy;
- tolerances: rounding, debounce, eventual consistency and collation;
- review policy: severity mapping, duplicate grouping, waivers with owner and
  expiry;
- environment context: modes, feature flags, seed assumptions and reset hooks.

Layering:

```text
built-in generic templates
< organization or domain pack
< project profile
< session override
```

Every invariant, probe and finding records the profile revision and hash.
Secrets are referenced through environment variable names, never embedded.
Benchmark runs use the default profile unless the profile hash is explicitly
recorded for a tuned comparison.

## 8. Derivation and execution flow

```mermaid
flowchart TB
  subgraph Inputs["Evidence and specification inputs"]
    Brief["Brief, requirements, acceptance criteria"]
    UI["DOM, ARIA, geometry, navigation"]
    Network["HTTP traffic, OpenAPI, GraphQL, JSON"]
    Source["Repository, diff, types, tests, DB"]
    Profile["Project profile: contracts, extractors, packs, policy"]
  end

  subgraph Derivation["Target modelling and derivation adapters"]
    BB["Black-box profiler and symbolizer"]
    WB["White-box spec-first analyzer"]
  end

  subgraph Core["Shared core library: src/core/invariants/"]
    Model["SoftwareModel and capability graph"]
    Policy["Provenance and confidence policy"]
    Templates["Template packs and metamorphic relations"]
    Invariants["Invariant records and typed AST"]
    Validator["Candidate validation"]
    Planner["Probe and coverage planner"]
    Renderer["Prompt and checklist renderer"]
    Evaluator["Pure invariant evaluator"]
  end

  subgraph Runtime["Runtime and verification"]
    Agent["Agent loop and tool executor"]
    Observe["Symbol extractors and observations"]
    Referee["Referee fresh replay, shrink, evidence"]
    Output["Findings, coverage, artifacts, profile hash"]
  end

  Brief --> BB
  UI --> BB
  Network --> BB
  Brief --> WB
  Source --> WB
  Network --> WB
  Profile --> Policy
  BB --> Model
  WB --> Model
  Model --> Invariants
  Templates --> Invariants
  Policy --> Invariants
  Invariants --> Validator
  Validator --> Planner
  Planner --> Renderer
  Renderer --> Agent
  Agent --> Observe
  Observe --> Evaluator
  Evaluator --> Referee
  Referee --> Output
  Output -.-> Planner
```

The five runtime phases are:

1. **Model and derive**: build `SoftwareModel`, instantiate templates, attach
   provenance and capability applicability.
2. **Validate**: discard candidates contradicted by observations or missing
   required symbols, cross-check spec and trace candidates, quarantine weak
   hypotheses.
3. **Plan probes**: compute an `entity × operation × field × role × transition ×
   invariant kind` coverage matrix; rank probes by risk, information gain and
   bounded cost; allocate black-box and white-box direction budgets.
4. **Execute and check online**: run probes with property-based/stateful action
   generation and metamorphic transformations; evaluate state invariants after
   actions and temporal formulas over traces; update coverage and hypotheses.
5. **Confirm and feed back**: submit typed candidate finding to the referee;
   replay from fresh state; shrink; hash evidence; update invariant model,
   coverage gaps and confidence.

```mermaid
sequenceDiagram
  participant Input as Brief, profile and public evidence
  participant Core as Shared invariant core
  participant Agent as Agent and browser tools
  participant Check as Online checker
  participant Ref as Referee
  Input->>Core: Build SoftwareModel and candidate invariants
  Core->>Core: Apply provenance policy, capability gates and validation
  Core->>Agent: Render probe plan, tasks and typed oracle guidance
  Agent->>Check: Actions and observations
  Check->>Check: Evaluate state invariants and temporal formulas
  Check-->>Agent: Coverage, hypotheses and failure signal
  Agent->>Core: Propose finding with invariant and oracle
  Core->>Ref: Invariant, provenance, probe scenario
  Ref->>Ref: Fresh replay, deterministic check, shrink and evidence
  Ref-->>Core: Confirmed or quarantined finding
  Core->>Core: Update coverage, confidence and uncovered capabilities
```

## 9. Shared core library and module architecture

The shared logic lives under `src/core/` as the library used by every upper
layer. The existing `src/core/` files remain the model, arms, directions,
limits and discovery boundary. New invariant code belongs there, not in
`src/server/agent.ts`, `src/verifier/referee.ts` or `src/core/discovery.ts`.

### 9.1 Proposed module layout

```text
src/core/
  invariants/
    model.ts             SoftwareModel, entities, fields, operations, states,
                         transitions, roles, views, capabilities, symbols
    invariant.ts         Invariant schema, kinds, provenance, confidence,
                         validation status, arm visibility
    expression.ts        Typed predicate and temporal AST; pure scalar/money/
                         date/string/collection comparison helpers
    templates.ts         Built-in template registry and capability parameters
    metamorphic.ts       Relation patterns and transformation descriptors
    derivation.ts        Pure candidate derivation from model + brief +
                         contracts + schema + observations + source claims
    validation.ts        Candidate consistency checks, confidence promotion,
                         cross-source validation
    policy.ts            Arm provenance gates and evidence rules
    profile.ts           Profile schema, layering, merge, hash, validation
    probe.ts             Coverage matrix, probe ranking, stateful/property
                         generation descriptors, shrinking hints
    render.ts            Prompt, discovery checklist, task list and artifact
                         rendering from the same invariant records
    eval.ts              Pure invariant evaluation over typed observations
    limits.ts            Numeric bounds for all new collections and strings
  discovery.ts           Discovery adapter rendering from shared invariants
  directions.ts          Direction planning using probe priority and arm rules
  arms.ts                Existing arm policies
  browser-snapshot.ts    Existing snapshot schema, extended for symbols
  limits.ts              Existing shared numeric bounds
  ...
```

The core modules are pure TypeScript. They may import only other core modules,
the existing `zod` schema library used by core discovery/directions/profile
validation, and `src/manifest.ts`'s `assert` helper. They do not import
`server`, `verifier`, `target`, Node filesystem, Docker, browser or network
modules.

### 9.2 Upper-layer adapters

| Layer | Responsibility |
| --- | --- |
| `src/server/observers` | Browser, network, geometry, API and state symbol extraction; produce typed observations |
| `src/server/profile` | Load profile file or HTTP field, validate at boundary, pass parsed value to core |
| `src/server/agent.ts` | Render task lines from core, call tools, submit candidate findings |
| `src/server/manager.ts` | Build session context, compose black-box/white-box derivation, write artifacts, record profile revision |
| `src/verifier/oracle.ts` | Adapt shell/HTTP/browser/detector oracle evaluation to core expression evaluation and existing oracle kinds |
| `src/verifier/referee.ts` | Fresh replay, deterministic validation, shrinking, evidence hashing, confirmed/quarantined status |
| `src/verifier/check.ts` | Deterministic checks and claims using the same compiled invariants |
| `src/verifier/state-graph.ts` | State graph adapter contributing states and transitions to `SoftwareModel` |
| `src/core/directions.ts` | Plan arms and directional budgets from invariant/probe priorities |
| `src/server/runtime-api.ts` | Accept profile/contract references and return model/invariant artifacts |
| `web/` | Show model, coverage matrix, invariants, provenance, confidence and validation status |

### 9.3 Dependency direction

```mermaid
flowchart BT
  subgraph Core["src/core shared library (pure)"]
    Inv["src/core/invariants/*"]
    Snap["src/core/browser-snapshot.ts"]
    Arms["src/core/arms.ts"]
    Limits["src/core/limits.ts"]
    Discovery["src/core/discovery.ts adapter"]
  end

  subgraph Verifier["src/verifier"]
    Oracle["oracle.ts adapter"]
    Referee["referee.ts"]
    Checks["check.ts"]
  end

  subgraph Server["src/server"]
    Agent["agent.ts"]
    Manager["manager.ts"]
    Observers["observers and profile loader"]
  end

  subgraph Clients["Clients"]
    HTTP["Web UI / HTTP API"]
    CLI["replay CLI / coding agents"]
  end

  HTTP --> Server
  CLI --> Server
  Server --> Verifier
  Verifier --> Core
  Server --> Core
```

No file in `src/core/` may import from `server`, `verifier`, `target`, `web` or
`node:*` outside pure utilities already allowed in the core layer. Conversely,
both arms and layers consume the same invariant types. Existing discovery
templates and oracle kinds become projections of the shared registry, not
parallel definitions.

### 9.4 Migration of current code

- `src/core/discovery.ts`: move `DISCOVERY_INVARIANTS`, `DISCOVERY_ORACLE_LIBRARY`
  and prompt heuristic text out of hardcoded blocks. Keep discovery plan schema
  and prepass API as a rendered projection for compatibility.
- `src/server/agent.ts`: remove duplicated boundary paragraph and responsive
  width prose. Receive rendered invariant tasks from core. Keep tool schemas and
  loop unchanged.
- `src/core/limits.ts`: move shared bounds for invariant counts, profile bytes,
  template packs, extractors, probes and observations here.
- `src/verifier/oracle.ts`: keep existing oracle schema as the external stable
  contract. Internally compile invariants to/from shared expression records
  where practical; do not duplicate evaluation logic in agent and referee.
- `src/verifier/referee.ts`: keep fresh replay and evidence behavior; require
  invariant provenance/confidence policy before confirming findings.
- `src/server/manager.ts`: build `SoftwareModel`, merge profile, store
  `invariants.json`, `model.json` and `coverage.json` artifacts, record profile
  hash.
- Tests: all core modules have pure unit tests; integration tests verify prompt
  rendering does not leak source into black-box, custom contracts execute, and
  referee rejects unsupported trace-only hypotheses.

## 10. Safety, limits and observability

All new structures follow TigerStyle bounds. Indicative initial limits:

| Resource | Bound |
| --- | --- |
| Profile bytes | 64 KB |
| Entities per model | 200 |
| Symbols per observation | 500 |
| Invariants per session | 256 |
| Invariant templates per pack | 128 |
| Extractors per profile | 128 |
| Probe tasks per plan | 128 |
| Scenario steps | existing 160 |
| Template packs per session | 16 |
| Evidence links per finding | existing bound |

Boundary validation occurs when reading profiles, contracts, schema documents
and source context. Interior code trusts parsed types. All loops over
templates, symbols, probes and invariants are bounded and assert their limits.

Observability artifacts:

- `model.json`: target model, capabilities, source provenance summary.
- `invariants.json`: applied, planned, skipped and quarantined invariants with
  provenance, confidence and validation status.
- `coverage.json`: capability/invariant coverage matrix and uncovered gaps.
- Existing `scenario.json`, `report.json`, `states.json`, `telemetry.json`.
- Session records include profile id, revision, hash and arm visibility.

## 11. Benchmark and evaluation rules

- QA Bench and other black-box benchmarks run with the default profile only.
  A tuned profile must record its hash and be reported as a distinct
  configuration.
- Ground truth, benchmark labels and fixture-specific rules never enter the
  model, templates or prompts.
- Evaluate separately on clean targets and bug-injected targets.
- Report precision, clean false positives, recall, per-area hits, score, token
  cost and duration.
- Test across app archetypes: content/CRUD, forms/workflows, query/analytics,
  commerce, project management, auth/admin.
- Do not reuse the QA Bench heuristic list as a hidden default. Generic
  templates must be justified by general software semantics and validated on
  clean apps before enabling.
- Keep black-box and white-box benchmark configurations distinct. White-box
  results must not be presented as black-box results.

## 12. Delivery phases

1. **Core foundation**: add `src/core/invariants` types, expression AST,
   provenance/confidence policy, limits and profile schema with pure unit tests.
2. **Black-box model and rendering**: capability detector, observable
   extractors, built-in template packs, replace static prose in discovery and
   agent with rendered invariant tasks. Add artifacts and UI model view.
3. **Online checking and probes**: state/query/transition/metamorphic templates,
   probe planner and coverage matrix, temporal evaluator, referee integration
   and shrinking.
4. **Trace inference and validation**: dynamic symbolization and candidate
   inference, hypothesis quarantine, cross-source validation, perturbation and
   promotion policy.
5. **Profiles and custom checks**: profile layering, custom contracts and
   extractors, CLI/API/UI input, versioned template packs.
6. **White-box spec-first pipeline**: source/schema/diff contract extraction,
   branch/path probe generation, coverage gap feedback, differential and
   role/mode contracts, cross-lens product links with strict arm isolation.
7. **Evaluation and calibration**: clean and buggy corpus across multiple app
   archetypes; tune default template packs for precision and cost; remove any
   benchmark-shaped defaults.

## 13. Open decisions to settle before coding phase 1

- Exact namespace for `src/core/invariants/` versus flat `src/core/` files.
- Whether template packs are declarative JSON/YAML only or support bounded
  TypeScript evaluator plugins.
- Whether profiles live in target harness config, server data, or both with a
  merge order.
- Initial temporal evaluator scope and whether full LTL is needed or a bounded
  `always/eventually/next/within` subset suffices.
- How the UI exposes coverage and invariant confidence without overwhelming
  users.

## 14. References

- Ernst et al., Dynamically Discovering Likely Program Invariants, IEEE TSE
  2001. https://plse.cs.washington.edu/daikon
- Barr et al., The Oracle Problem in Software Testing: A Survey, IEEE TSE 2015.
  https://doi.org/10.1109/TSE.2014.2372785
- Chen et al., A Survey on Metamorphic Testing, IEEE TSE 2016.
  https://doi.org/10.1109/TSE.2016.2532875
- Metamorphic Relation Patterns for Query-Based Systems, 2019.
  https://ieeexplore.ieee.org/document/8785455
- Metamorphic Relation Generation: State of the Art and Research Directions,
  ACM TOSEM 2025. https://doi.org/10.1145/3708521
- Mesbah et al., Invariant-Based Automatic Testing of AJAX User Interfaces,
  ICSE 2009 and IEEE TSE 2012.
  https://people.ece.ubc.ca/amesbah/resources/papers/tse11.pdf
- Vos et al., TESTAR: scriptless testing through graphical user interface,
  STVR 2021. https://doi.org/10.1002/stvr.1771
- Bombadil manual. https://antithesishq.github.io/bombadil/browser/
- Hypothesis stateful testing. https://hypothesis.readthedocs.io/en/latest/stateful.html
- fast-check model-based testing.
  https://fast-check.dev/docs/advanced/model-based-testing
- WebTestPilot. https://arxiv.org/abs/2602.11724
- SPINACH. https://doi.org/10.1145/3842652.3843198
- WebRISE, EMNLP 2026.
- Spec-Driven PBT. https://arxiv.org/abs/2611.15920
- AGORA+/Beet. https://doi.org/10.1145/3726524
- MINES. https://doi.org/10.1145/3744916.3773160
- DualMine. https://arxiv.org/abs/2609.27806
- Schemathesis. https://github.com/schemathesis/schemathesis
- State objects and statecharts for web testing, Communications of the ACM 2015.
  https://cacm.acm.org/magazines/2015/8/189845-testing-web-applications-with-state-objects/fulltext


## 15. Implementation map and settled decisions

The design is implemented in the following modules and adapters.

- `src/core/invariants/` contains the pure shared library: limits, expression
  parser and evaluator, SHA-256 profile hashing, software model, invariant
  records, provenance policy, profile layering, template registry, metamorphic
  relations, derivation, validation, probe planning, coverage matrix,
  evaluation and rendering.
- `src/core/discovery.ts` is now a compatibility adapter that builds a
  black-box model from the initial snapshot, derives validated invariants and
  projects them into the bounded discovery checklist, oracle guide and prompt.
- `src/server/observers.ts` extracts typed symbols for DOM, ARIA, URL,
  storage, geometry, literal, network, JSON pointer and header extractors.
  ARIA extraction uses explicit roles, native implicit roles, aria-labelledby,
  titles and placeholders. `BrowserSnapshot.symbols` carries bounded,
  truncated observations into the agent and referee replay. Network captures
  are awaited before snapshots, bounded in flight and in body size.
- `src/server/invariant-profile.ts` loads `.replay/target/invariant-profile.json`,
  validates and hashes it, and layers the per-session `invariantProfile`
  override supplied through the session API. `replay invariant-profile
  --root <dir> [--file <path>|--set <json>] [--json]` provides CLI authoring
  through the same validated writer as the HTTP API.
- `src/server/spec-extractor.ts` produces bounded spec-first source claims from
  changed files and parsed unified-diff hunk ranges for white-box derivation;
  unchanged files fall back to bounded whole-file slices. Source claims remain
  white-box only and carry entry paths when known.
- `src/server/manager.ts` builds the per-session software model and invariants,
  validates them against the initial snapshot observation, records the profile
  id, revision and hash, writes `model.json` and `invariants.json`, extends
  `coverage.json` with the invariant coverage matrix, and passes the same
  invariants, probe plan and symbol extractors to the agent and referee. Plans,
  directions and reports are projected per arm. After the agent run it applies
  online invariant evaluations, infers trace hypotheses from real runtime
  observations, merges state graph states and transitions, updates coverage
  from exercised and falsified invariants, records runtime evaluation summaries
  in `invariants.json`, and refreshes cross-lens link artifacts for completed
  group sessions.
- The agent receives the prioritized probe plan, renders it in the initial and
  resume prompts, evaluates all target invariants after every browser action
  and at the initial state, emits bounded `invariant_evaluation` events,
  includes falsified invariant notices in browser tool results and renders
  initially falsified invariants as priority tasks with a `FALSIFIED` marker,
  and returns the bounded observation trace and latest evaluations to the
  session runner.
- `src/verifier/oracle.ts` adds the typed `invariant_expression` oracle so
  custom profile contracts execute against extracted symbols during immediate
  checks and fresh referee replays. The oracle records tolerance and optional
  profile collation, referee candidates inherit the referenced invariant's
  collation tag when the oracle omits one (including when the invariant id is
  only carried by the oracle), and immediate agent oracle checks apply the same
  invariant collation before rejecting a candidate.
- `src/verifier/state-graph-model.ts` merges crawled states and transitions
  into the software model with trace provenance, giving trace states self
  checks and trace transitions preconditions and postconditions.
- `src/verifier/referee.ts` applies the invariant provenance policy before
  confirming a candidate tied to an invariant id and quarantines inadmissible
  or unsupported candidates. Candidates requiring deterministic fresh
  confirmation are quarantined unless both bounded attempts reproduce; missing
  attribution and regression scenarios preserve profile and invariant
  provenance fields. Stored regression scenarios resolve invariant policy from
  their recorded provenance when a DOM-derived invariant is absent from the
  planning set, reject inadmissible provenance, and always require fresh
  deterministic confirmation. Referee and deterministic-check browser replay
  apply profile tolerances, debounce and eventual-consistency waits and
  ignored-route blocking from the same invariant profile used by the agent.
- `src/server/runtime-api.ts` exposes target invariant profile reads and writes
  through `/api/targets/:id/invariant-profile`.
- `src/verifier/planner.ts` consumes prioritized probe and invariant plans when
  ordering and enriching exploration directions. Directions carry their
  prioritized `probeTaskIds`, `invariantIds` and matching oracle templates, and
  core direction prompts render those priorities.
- `src/server/spec-extractor.ts` emits white-box source claims for routes,
  validation rules, role guards, database constraints, tests, error paths,
  branch conditions, finite enums and numeric bounds. Source claims carry entry
  paths when known so their probes navigate to the affected route.
- `src/server/invariant-session.ts` computes invariant coverage gaps and records
  them alongside runtime evaluation summaries. `coverage.json` now includes
  `invariantGaps` in addition to the full capability and invariant matrix.
- `src/core/invariants/links.ts` and `src/server/cross-lens-links.ts` link
  black-box and white-box findings in the same group by invariant id, oracle
  signature, normalized title or title-token overlap while preserving both
  session and arm identities. Session runs write `cross-lens-links.json` and
  `/api/groups/:id/cross-lens-links` returns the group links.
- `evals/invariant-calibration.ts` and `test/invariant-calibration.test.ts`
  provide a deterministic in-memory symbol/contract calibration corpus across
  content, forms, query, commerce, project-management and auth/admin
  archetypes. The calibration command reports precision, recall, per-archetype
  detections, clean false positives, estimated tokens and duration for that
  corpus. `evals/invariant-target-calibration.ts` and
  `test/invariant-target-calibration.test.ts` exercise clean and bug-injected
  local HTTP targets through Chromium across the same six archetypes and report
  precision, clean false positives, recall, per-area hits, score, estimated
  invariant-budget token cost (marked as an invariant cost sum with zero model
  token usage), per-area profile id, revision and hash, and duration. It is
  available as `bun run calibrate:invariant-targets`; the deterministic
  in-memory corpus uses the same token cost source fields.
- Invariants, probes and findings record profile identity, revision and hash.
  Profile enforcement covers `maxInvariants`, ignored-route filtering and
  navigation blocking, destructive-action guardrails, exploration policy
  budgets, action weights, shrink and retry policy, template pack priority and
  confirmation policy, tolerances (rounding, debounce, eventual consistency and
  collation), prompt guidance for environment and role credential references,
  duplicate grouping, severity mapping and active waivers. Profile aliases
  accept `applies_when` contracts, validate extractor and contract-symbol limits,
  selectors (including empty attributes, malformed attribute operators,
  unquoted values with spaces, quoted attribute contents and CSS case flags,
  while accepting valid quoted selectors such as `a[href="#"]` and
  `input[type="text" i]`), literal and probe-action secrets using
  token/weak-password/assignment/high-entropy heuristics without rejecting
  ordinary identifiers, UI words such as `Password` or `secret`, or examples
  such as `user01`, `secretary` and `Welcome1234567890`, and template pack
  collisions at the boundary, and bound
  capability creation and object traversal for large valid domain profiles.
  CLI `--file` profile input checks its byte size before reading and parsing,
  and numeric flags report typed usage errors rather than assertion failures.
- Built-in templates carry executable expression, temporal, detector or layout
  predicates. Runtime snapshots automatically provide generic `page.ready`
  (rendered non-loading content present and not loading), `page.loading`
  (structural progressbar roles and aria-busy containers captured even for
  zero-size indicators without displacing interactive controls, with hidden
  ancestors excluded, or exact loading/please-wait labels and messages)
  and `page.content` (rendered non-loading content present) symbols, so
  implicit runtime, temporal and navigation templates execute without profile
  authoring rather than remaining unconditionally true; loading resolution
  templates evaluate `page.loading == false` over the trace, blank-shell uses
  rendered content, and state implication compares loading with rendered
  content so loading-only states falsify it while loading alongside content
  holds. Domain-data
  templates remain
  profile-dependent: their formula symbols must be supplied by profile
  extractors or observed symbols, and otherwise evaluate as unverifiable and
  appear in coverage gaps rather than producing false failures. All built-in
  packs are instantiated where capabilities or field metadata apply, including
  query, operation, role, temporal, metamorphic, differential and visual
  templates. Temporal `within` evaluates the initial state and future window and
  treats incomplete windows and missing symbols as unverifiable; `eventually`
  returns unverifiable while the predicate has not held, including partial
  traces and missing symbols, and online evaluation never downgrades an earlier
  falsified result. Custom template packs are additive and honor declared
  expression, temporal, detector and layout oracle kinds, ignoring formulas for
  non-expression oracles. Profile pack ids are checked for duplicates,
  built-in collisions and pack-count bounds, and profile-supplied
  priority/confirmation policy applies to built-in packs. Contract oracle
  kinds, `compare` semantics (including `boolean_false`), temporal `implies`,
  and lambda syntax for `unique`, `distinct`, `sorted` and `sorted_by` are
  supported. Distinct profile contracts are deduplicated by invariant identity
  rather than statement text, and temporal contracts derive one contract
  invariant without duplicate temporal-template entries. Contract ids use
  hash-marked colon suffixes for ids that need normalization or exceed the
  short stable form, keeping them disjoint from literal contract ids, and
  derived-id collisions between distinct template invariants are resolved with
  deterministic hash suffixes based on the full subject, capabilities and
  provenance signature instead of dropping candidates even when long subjects
  truncate the statement. Required symbol
  applicability ignores null placeholder symbols from the model, so missing or
  unextracted symbols are detected while profile contracts remain applicable
  through their probes.
- Session artifacts and directions are projected per arm, so black-box plans,
  reports and directions never include white-box source risks, source-derived
  invariants, changed-file lists or source-impact fields. White-box fallback
  directions prioritize source-derived probes independently from black-box
  directions. Deterministic check replay compiles profile invariants and passes
  them, their profile config and the arm to the referee.
- Shared check and referee replay honor profile `shrink` and `retry` policy;
  unattributed and contract findings require deterministic fresh confirmation.
- `web/src/components/SessionView.tsx` shows profile identity, invariant
  provenance, confidence, validation status and coverage counts from the
  session artifacts.

Settled open decisions:

- The shared namespace is `src/core/invariants/`.
- Built-in template packs are pure TypeScript registry data. Projects can also
  declare bounded custom template packs under `templatePacks[].templates` in
  their invariant profile, with declarative predicates and probes.
- Profiles live in `.replay/target/invariant-profile.json`; a session override
  is layered above the file profile and the merged profile is recorded in the
  session. Secrets remain environment variable references only.
- The bounded temporal evaluator supports non-nested `always`, `eventually`,
  `next`, `within` and `implies` over predicates. Nested temporal formulas are
  reported as unverifiable rather than guessed. `within` includes the initial
  observation in its bounded satisfaction window and returns unverifiable for
  incomplete windows that have not yet held.
- The UI exposes a compact target invariant model card plus artifact links
  instead of a dense full-matrix view.

Verification is covered by `test/core-invariants.test.ts`, existing discovery,
oracle and referee suites, a live Chromium integration test that extracts
custom DOM symbols, evaluates a custom expression contract, records an
`invariant_expression` finding candidate and checks black-box prompt isolation,
`test/referee-e2e.test.ts` for fresh replay of expression contracts and
confirmation policy, and `bun run calibrate:invariant-targets` for clean versus
bug-injected HTTP target calibration across six archetypes.
