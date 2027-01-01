# Branch verification context

## Problem

Users should not have to describe which buttons and forms to test. A white-box run reads the
branch and tests the behaviour the change could break.

A target can store an absolute `repoRoot`, or a request can pass `targetRoot`. At session start
the server inspects that Git worktree and records the branch, base, revision and bounded diff.
White-box jobs see it in their prompt and can call `search_source` and `read_source`. Black-box
sessions get none of it. Findings still need behaviour seen in the browser; the diff is context,
not proof.

## Limits

| Resource | Limit | Unit |
| --- | --- | --- |
| Repository root path | 500 | characters |
| Git command timeout | 5 | seconds |
| Git arguments | 16 | arguments |
| Changed files included | 60 | files |
| Diff text | 40,000 | characters |
| Diff stat | 2,000 | characters |
| Source file size | 512,000 | bytes |
| Source read slice | 400 | lines |
| Source read output | 24,000 | characters |
| Source search | 60 matches, 10 | seconds |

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
- The model can read source repeatedly. Turn, token and time limits of the job bound it.

## Napkin math

A Git inspection runs once per run: one worktree query, one revision
query, one branch query, up to three base-branch probes and three diff queries. Each is a
local process with a 5-second timeout and bounded capture. The resulting context is at
most about 45 KB, stored once in each session record and repeated in the initial prompt.
One source read adds at most 24 KB to a job, and old results are cut when the transcript is
compacted.

## Interfaces

- `TARGET.repoRoot`: validated absolute path persisted in `data/web-targets.json`.
- `collectSourceContext(repoRoot)`: returns branch, base, revision, changed files,
  bounded diff, dirty flag and truncation flag.
- `readSourceFile(context, path, offset)`: returns a bounded, line-numbered slice or a
  `SourceContextError`.
- `searchSource(context, pattern, path)`: returns bounded matches from tracked files.
- `SessionRecord.source`: immutable context attached at session start and rendered in the
  session header.

## Control plane and data plane

The control plane is one synchronous Git inspection during `SessionManager.start`, before
sessions are recorded. It batches the small set of Git reads and validates the boundary
once. The data plane is per-session model interaction: bounded source reads and
browser actions. Safety wins over speed: session start waits for bounded Git commands so
the branch context and deployed state are recorded before the agent acts.
