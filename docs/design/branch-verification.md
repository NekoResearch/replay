# Branch verification context

## Problem

Users should not have to describe which buttons and forms to test. A run should verify the
invariants that a code branch is supposed to preserve. The agent gets the current branch
state from the target's repository, derives what must remain true from the branch change,
and proves it through the running application in a browser.

A target can store an absolute `repoRoot`. At session start the server inspects that Git
worktree, records the branch, base branch, revision and bounded diff, and attaches the
context to every session in the run. The agent sees the context in its initial prompt and
can call `read_file` to inspect bounded slices of repository files. Findings still require
observed browser behavior; the diff is context, not proof.

## Limits

| Resource | Limit | Unit |
| --- | --- | --- |
| Repository root path | 500 | characters |
| Git command timeout | 5 | seconds |
| Git arguments | 16 | arguments |
| Changed files included | 30 | files |
| Diff text | 12,000 | characters |
| Diff stat | 2,000 | characters |
| Source file size | 512,000 | bytes |
| Source read slice | 240 | lines |
| Source read output | 12,000 | characters |
| Source reads per session | 12 | calls |
| User prompt | 48,000 | characters |
| Checkpoint messages | 200 | messages |
| Checkpoint state | 1,200,000 | characters |

## Fault model

- Git can be missing, slow or return a non-zero status. The Git helper has a fixed
  timeout and bounded output; an invalid repository root or failed Git query fails
  session start before any browser context is created.
- A branch may have no base branch. The context records `baseBranch: null` and diffs the
  worktree against `HEAD`.
- Working tree changes are included by diffing the merge base against the working tree.
  Untracked files are not included, and `dirty` records tracked uncommitted changes.
- Source reads can request paths outside the repository, symlink escapes, `.git` files,
  binary files, oversized files or past-the-end offsets. Each is rejected as an operating
  error returned to the model, not an assertion failure.
- The model can call `read_file` repeatedly. A per-session counter bounds reads to 12,
  persisted in the checkpoint so recovery cannot reset the budget.
- A browser run can fail, time out or be stopped independently of source inspection.
  Source reads do not consume browser actions, so a 40-action run keeps its full browser
  budget while reading code.

## Napkin math

A Git inspection runs once per run, not per direction: one worktree query, one revision
query, one branch query, up to three base-branch probes and three diff queries. Each is a
local process with a 5-second timeout and bounded capture. The resulting context is at
most about 14 KB, stored once in each session record and repeated in the initial prompt.
Source reads cap file input at 512 KB and output at 12 KB, so twelve reads add at most
144 KB to model context per session and are further bounded by the checkpoint limit.

## Interfaces

- `TARGET.repoRoot`: validated absolute path persisted in `data/web-targets.json`.
- `collectSourceContext(repoRoot)`: returns branch, base, revision, changed files,
  bounded diff, dirty flag and truncation flag.
- `readSourceFile(context, path, offset)`: returns a bounded, line-numbered slice or a
  `SourceContextError`.
- Agent tools: existing browser tools plus `read_file`; `source` events are emitted to
  the session timeline and streamed over SSE.
- `SessionRecord.source`: immutable context attached at session start and rendered in the
  session header and branch verification card.

## Control plane and data plane

The control plane is one synchronous Git inspection during `SessionManager.start`, before
sessions are recorded. It batches the small set of Git reads and validates the boundary
once. The data plane is per-session model interaction: bounded `read_file` calls and
browser actions. Safety wins over speed: session start waits for bounded Git commands so
the branch context and deployed state are recorded before the agent acts.
