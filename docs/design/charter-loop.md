# Charter loop

Status: accepted. Replaces `invariant-model.md`, `time-bounded-qa-architecture.md` and
`verifier-v2.md`. The profile and oracle parts of `verifier-v2.md` now live in the technical
reference. Git history keeps all three.

## Problem

Replay explores a running web application, finds behaviour that is wrong, and proves it. A run
has a time budget. The output is a list of defects a developer can act on.

The previous design found few real defects. The measured causes, from 53 benchmark sessions:

| Cause | Evidence |
| --- | --- |
| Verification destroyed the target | 2 of 288 candidates confirmed; every Metabase, Saleor and Twenty run lost its app on the first reset |
| Fixed suite | 71% of graded findings were layout or detector output and earned 25% of the points |
| Behaviour findings were rare but good | 29% of findings, 75% of the points, 36% hit rate against 13% and 5% |
| Weak browser | 90-element cap, no dropdown, dialogs dismissed, one tab, no screenshots, cross-origin calls blocked |
| One slow agent | about 5.2 s per step, 11 of 30 minutes unused at the median |
| White-box switched itself off | one saved regression or claim replaced the whole exploration plan |

## Evidence behind the direction

- SWE-sweep-GUI (arXiv 2612.23840): the best agent finds 13% of bugs, 25% when told the area and
  92% when given the scenario. Scenario design is the bottleneck, so the model must design
  scenarios from the real app and code must not substitute templates.
- GUITester (arXiv 2601.04500): agents route around defects or blame themselves. Separating
  exploring from judging raised F1 from 33.4% to 48.9%.
- Momentic Mo (momentic.ai/docs/mo, momentic.ai/blog/qa-bench): plan coverage from the app, run
  parallel investigators, hand each suspected bug to a separate reproducer that starts clean.
  Their benchmark also reports that the browser tool matters as much as the model.
- Our data: precision was already 81%. The gap is recall, so throughput and scenario quality come
  before any further filtering.

## Shape

```
survey ──> charters ──> investigators (N in parallel) ──> suspicions ──> reproducers ──> report
              ^                    |                                          |
              └── replan when the queue runs dry <──── notebook <─────────────┘
```

1. **Survey.** One agent logs in, walks the app and writes down its surfaces. White-box runs also
   get the diff and repository search. It adds charters as it learns, and
   investigators start on the first ones while the survey continues.
2. **Charter.** A testing question about this app: area, mission, concrete scenarios, risks, start
   path, and the shared resources it modifies. The model writes it. There are no templates.
3. **Investigate.** Each investigator owns one charter and one browser context that starts from
   the survey's login state. It files a suspicion the moment something looks wrong.
4. **Reproduce.** A different agent receives the claim, not the reasoning, and tries to make it
   happen again in its own context with its own data. The context starts with the survey's login when
   the survey signed in, unless the claim sets `signedOut`, which every filed claim must answer. The
   survey signed in when it typed a password and the action that then left the password form, other
   than opening another address, changed cookies or storage. This is saved with the login, so a continued session knows it too. A login kept
   only on the server, without any change in the browser, is missed, and the reproducer then signs
   in itself. A claim tried with that login is
   never saved as a regression, because its steps do not sign in. It answers `confirmed`, `not_reproduced`,
   `not_a_bug` or `blocked`. It never resets or stops the target. `confirmed` and `not_a_bug`
   both need a tested answer to "could this be by design?": the strongest explanation, what was
   done in the application to test it, and whether it held. Only the application counts as proof,
   not knowledge of the product. The verdict schema refuses an answer that has no test or that
   contradicts it. `not_a_bug` must also quote the application: at least three words, found in the
   titles, labels or text of the last 40 page states or command outputs, not already in the claim, and
   not typed by the reproducer itself, for example with `echo`. Refs, roles and
   our own wording do not match. This proves the words were there, not that they explain the
   behaviour. If the test settles nothing, the claim is confirmed when it is wrong for a reasonable
   user, and `unclear` when
   the reproducer cannot tell. `unclear` needs the same test, is stored as `blocked` with a reason
   that says so, and is reported as unverified. The answer is part of `reason`.
5. **Replan.** When charters run out and time remains, the planner reads the notebook and writes
   more. Investigators may also propose follow-ups.
6. **Report.** One model call groups duplicates. Every suspicion appears with its outcome and the
   reason for it.

Reproduction jobs run before charter jobs in one shared worker pool, so evidence is fresh and
nothing waits for the end of the run. With two or more workers, one keeps exploring while charters
are queued.

A session that ends without a single charter has status `failed` with the cause.

### Black-box and white-box

Both arms run the same loop as separate sessions with separate notebooks. The only differences
are the survey input and two extra tools.

| | Black-box | White-box |
| --- | --- | --- |
| Sees | running app | running app, diff, repository |
| Extra tools | none | `search_source`, `read_source` |
| Charters come from | surfaces | surfaces and the behaviour the diff changes |
| May report | runtime behaviour | runtime behaviour only |

Saved regressions and claims never replace exploration. `commit` and `pr` runs execute them
through the check lane beside the exploration, on a separate target instance. Checks have their own
time limit, equal to the session budget but at most 60 min, counted from when their target is up.
They stop when the exploration fails; a build already under way finishes first.

The black-box arm gets the target shell only when the request sets `shell.enabled`, because a shell
can read the code.

### Deterministic lane

`replay check` stays model-free. It replays authored claims and saved regressions from a fresh
target with typed oracles. A confirmed finding becomes a regression only when the reproducer
states a typed check that is true at the end of its own steps, about the last thing it saw. Page
checks count only when that was a page. `output_contains` and `output_absent` read the stdout of the
last command, which must exit 0, or the last HTTP response with its status line. They are saved as
`shell_stdout_*` or `http_response_*` checks, and the replay runs that command or request once, as
the check. `output_absent` needs text that the claim
expected, as any other missing text proves nothing. An earlier command is replayed even when it exited
non-zero, because it may still have prepared something; one that was refused or timed out is not. Nothing is saved when the job typed
into a password-like field, or when its steps or check contain a secret typed by any job. Stored regressions that use
a removed oracle are dropped when the file is read.

Replay finds out what a target offers before the survey, so nothing has to be configured:

| The target | Its testers get |
| --- | --- |
| has an address that answers with HTML | the browser |
| has an address that answers with anything else | `http_request` and the browser |
| has no address | `run_command` |

Requests are not offered for an application with pages. Its users go through the forms, and a bug
that needs a request around a form is not one they can meet. Redirects on the same origin are
followed first, and an address that does not answer counts as a web page.

A target without an address is a terminal application. Its testers get `run_command` and no
browser, and no recording is made. They share one container, so they are told to work in their own
folder. Before each job Replay checks that the container still runs.

## Types

```ts
interface Charter {
  id; area; mission; scenarios: string[]; risks: string[]; startPath; modifies: string[];
  origin: "survey" | "replan" | "follow-up";
  status: "queued" | "running" | "done" | "interrupted"; outcome: string | null;
}
interface Suspicion {
  id; charterId; title; severity; expected; actual; steps: string[]; startPath; signedOut?: boolean;
  evidence: string[];
  reproduction: Reproduction | null;
}
interface Reproduction {
  outcome: "confirmed" | "not_reproduced" | "not_a_bug" | "blocked"; reason;
  steps: string[]; evidence: string[]; scenario: ScenarioStep[]; oracle: OracleSpec | null;
}
interface Notebook { version: 1; surfaces; charters; suspicions; replans }
```

`GET /api/sessions/:id/notebook` and `report.json` expose a view without the survey notes and the
recorded steps, because those can contain credentials.

`Notebook` is the only shared state. It changes through pure functions, is saved after every
change, and is enough to resume a session after a restart.

## Modules

| Module | Job |
| --- | --- |
| `src/qa/notebook.ts` | state, transitions, scheduling rules, prompt rendering |
| `src/qa/ledger.ts` | what one job cost: total, model and tool time, turns and steps |
| `src/qa/turn-loop.ts` | bounded model loop: deadline, budget, transcript compaction, screenshots |
| `src/qa/login-watch.ts` | evidence that the survey signed in |
| `src/qa/quote.ts` | whether a quote can show intent |
| `src/qa/tools.ts` | tool schemas and execution over browser, shell and source |
| `src/qa/roles.ts` | prompts and tool sets for surveyor, investigator, reproducer, planner, editor |
| `src/qa/mission.ts` | worker pool that runs a whole session over a notebook |
| `src/qa/entry-kind.ts` | tells a web page from an API |
| `src/qa/output-check.ts`, `page-check.ts` | decide whether a reproducer's check may be saved |
| `src/qa/report.ts` | notebook to findings, summary and regressions |
| `src/qa/carry.ts` | checks notes from an earlier session and turns them into a starting notebook |
| `src/qa/reproduce.ts` | one reproducer for one claim, without a session |
| `src/server/browser-requests.ts` | which open requests an action waits for |
| `src/server/browser.ts` | Playwright driver used by both lanes |
| `src/verifier/scenario-runner.ts` | fresh-state replay of claims and regressions |
| `src/server/manager.ts` | session lifecycle: normalise, queue, provision, run, persist |

## Browser

Playwright's own AI snapshot and `getByRef` replace the injected snapshot script. They cover
iframes, shadow DOM, clickable elements without a role, open dialogs and any number of elements.

- Actions: click (with double, right and modifier variants), hover, drag, type, select, press,
  upload, navigate, back, forward, reload, scroll, resize, wait, tabs, dialog.
- Dialogs are accepted by default and reported in the observation. The agent can ask to dismiss
  the next one.
- <a id="when-a-page-has-settled"></a>A page has settled when nothing that could still change it is
  open, and it has neither changed nor run long code for 300 ms. A request counts while it is
  younger than 10 s or was started by the current action, so a slow save or page load from the
  action before is waited for. A live connection is not, once it is 10 s old; one that is opened
  again more often than that costs each action the full 5 s. An event stream counts like a request
  when it was opened inside a page, as the answer of a chat is, and not when a page load opened it.
  A script counts for 2 s, because blocked third-party scripts are common. In Chromium, scripts of
  shared workers never finish, so the DevTools protocol names them and they are left out.
- When an action has waited 5 s, a request open for at least 4 s is reported once as `stuck`, which checks can
  test for. A stream still open, a page still changing and a page that keeps polling are only notes
  to the agent.
- Known gaps: a request that starts after its action has settled and never ends is missed when the
  next action ends more than 10 s later. a result that arrives later on a connection older than 10 s is not waited for. Only
  the main document is watched for changes, not frames, shadow roots or attributes. A page that
  never stops changing costs about 2 to 3 s per action. A survey that signs out again at its end
  still counts as signed in, and so does a rejected password that leads to a page without a password
  field and changes cookies or storage.
- New tabs become the current tab and are reported. An action waits up to 5 s for a tab it opened.
  A tab that never loads a page, as a download link opens, is closed and reported.
- Requests to other public origins are allowed. Connections to private, local or unresolvable
  hosts are blocked, except the target. A small SOCKS proxy inside the driver resolves each name
  and connects to the address it checked, so redirects, WebSockets and changing DNS answers are
  covered. Chromium sends no WebRTC traffic outside the proxy, and WebRTC is
  turned off in Firefox and WebKit. WebKit on macOS never proxies loopback, so there only a
  redirect to another loopback port still gets through.
- Top-level navigation away from the target is blocked, and a redirect to a public site is undone
  and reported. A page that does this more than 50 times ends the job.
- A ref that is no longer on the page fails at once instead of waiting for the action timeout.
- Text typed into a password field, or a field labelled like one, is hidden in every later event,
  in the notebook view and in the report, for all jobs and after a restart. It is kept in
  `agent-state.json` (mode 0600). A secret under 4 characters, or a very common word
  such as `admin` or `test`, is hidden only as a whole word.
  Not covered: text the model wrote before the value was typed, the Playwright trace of a full
  recording, saved shell output, and passwords given as a prompt answer or by single key presses.
- Console errors, page errors and failed requests appear as signals on the action that caused
  them. They are hints. Nothing is filed automatically.
- Each state change returns a screenshot to models that accept images. If the provider rejects
  images, the session continues with text.
- Recorded steps use role, accessible name and index, so they read well and replay without refs.

## Limits

| Resource | Limit |
| --- | --- |
| Session time budget | 2 to 240 min, default 30 |
| Parallel workers per session | 1 to 8, default 4 |
| Charters per session | 64 |
| Queued charters | 24 |
| Replans per session | 8 |
| Suspicions per session | 96 |
| Survey | 40 turns; asked to finish after 15% of the budget (1 to 20 min), stopped at 20 min |
| Investigation | 60 turns, 12 min |
| Reproduction | 40 turns, 6 min |
| Planning | 12 turns, 3 min |
| Grouping duplicates | 2 turns, 1 min |
| Follow-up charters per charter | 2 |
| Model turn | 120 s, 3 attempts |
| Wait for a stated rate limit | 120 s at a time, not counted as an attempt |
| Tool calls per turn | 8 |
| Snapshot sent to the model | 24,000 characters |
| Transcript before compaction | 160,000 characters; the last 8 tool messages (up to 8 results each) stay whole, then 4, 2 and 1 if needed |
| Screenshots in context | 2 |
| Browser action | 10 s; navigation 20 s; then up to 5 s to settle, with at most 40 polls for drawing |
| Requests watched per browser | 2,000; a script for 2 s, others until 10 s old |
| Log events per job | 2,000 |
| Tabs per context | 6 |
| Source search | 60 matches, 10 s |
| Source read | 400 lines |
| Active sessions | 5 by default, 12 maximum |

## Schedule

For budget `T`: finalise is `clamp(3% T, 10 s, 60 s)`. New charters stop at `T - max(15% T, 60 s)`,
and running investigators are asked to finish then. Reproduction may use everything up to
finalise. If nothing is left to reproduce or investigate, the planner is asked for more work
until the replan limit. When it adds nothing, it is asked again only after another charter ends.

## Fault model

| Fault | Behaviour |
| --- | --- |
| Model turn fails or hangs | retried twice with backoff, then that job ends; the session continues |
| Provider is busy (429 without a wait, or 5xx) | all jobs wait 2 s, doubling to 60 s, up to 10 times (about 5 min) |
| Provider asks for a wait over 120 s | the session ends with the provider error |
| Provider states a rate limit | all jobs wait for the stated time, then continue |
| Authentication or quota failure | session stops at once, keeps its notebook, status `failed` with the cause |
| Browser or page crashes | that job ends as interrupted; the charter is retried once |
| Target stops responding | reproductions become `blocked` with the reason; three in a row stop the session as blocked |
| Deadline | jobs are aborted, open suspicions are reported as unverified with the reason |
| Server restart | the notebook is reloaded; running charters return to the queue; beyond 20 interrupted sessions the rest are closed as failed |
| Reset fails or is cancelled | instance state is kept with `resetInterrupted`, so the next reset repairs it |
| Prompt injection from the page | page text is data; tools can only reach the target, its shell and the repository |

## Napkin math

One agent took 5.2 s per step, or about 270 steps in the time it used. Four workers over 28 usable
minutes give about 1,300 steps, five times the exploration. Model cost was $0.33 per run and grows
with steps, so about $1.60 on the same model. Each browser context uses roughly 150 MB, so four
workers need 600 MB. The network to the model is the slowest resource; the pool exists to hide it.

## What is removed

| Removed | Reason |
| --- | --- |
| `src/core/invariants/*`, `invariant-session`, `invariant-profile`, `spec-extractor`, `observers` | findings tied to an invariant matched 16% of the time, against 18% without |
| `portfolio`, `discovery`, `directions`, `planner`, `risk-planner` | keyword templates and fixed lenses replaced by charters |
| `findings/ledger`, `target-lease`, `state-graph*`, `cross-lens-links` | notebook replaces them |
| Candidate half of `referee` | reproducer replaces it |
| Plan preview and direction boards | charters are written from the running app, so there is nothing to preview |
| Human takeover | ambiguous with parallel browsers; pause, resume and stop stay |
| Layout warnings, `invariant_expression`, `metamorphic_unchanged` and `layout_issue` oracles | low hit rate, or only reachable through the removed layers |

Kept unchanged in purpose: target runtime, manifest, telemetry, provider settings, targets,
claims, roles, faults, mode parity, base differential, exports, evals.

## Alternatives rejected

- **Patch the referee.** Faster resets still replay a 200-step trace per finding. The shape is
  wrong, not the constant.
- **Spare target per reproduction.** Correct for shared state, but it doubles memory and start
  time. Clean contexts with their own data cover most findings. It can be added as a lease later.
- **Keep invariants as hints.** They cost 11,000 lines and showed no lift. History keeps them.
- **A framework for agent graphs.** One queue and one pool are enough.

## Verification

1. Unit tests for every notebook transition and scheduling rule.
2. Browser tests against pages that work by construction, one per blind spot listed above.
3. A mission test with a scripted model: survey, investigate, reproduce, replan, deadline, crash,
   resume.
4. The reset probe that lost a target must pass.
5. A real-model run of the old and the new design with the same model, time and app.
6. Later, when the provider quota returns: QA Bench, plus an app outside it.

A tenfold result is a goal, not a claim. The gate for calling this an improvement is more
confirmed, distinct behaviour defects per minute than the old design on the same app and model.
