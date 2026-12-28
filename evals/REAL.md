# Real-codebase discovery benchmark

A second discovery benchmark exercises actual open-source repositories rather
than synthetic fixtures. It uses the same no-assistance scoring shape:

- clean variant: the unmodified application under test; expected verdict
  `inconclusive` with zero referee-confirmed findings
- bug variant: one real source file is patched with a behavioral defect;
  expected verdict `failed` with at least one referee-confirmed finding
- verification profile contains no claims and no oracle hints
- instruction only asks Replay to explore the running application and report
  reproducible defects; it does not name a feature, flow or bug
- the repository is the actual codebase under test and is arranged as a base
  commit on `main` plus a `feature/replay-eval` commit. The bug variant commits
  the seeded defect in that feature commit; the clean variant commits a harmless
  comment in the same file. Changed files and the branch diff are therefore
  present for white-box arms, while black-box arms receive no repository,
  source, diff or `read_file`
- the target credentials needed to sign in are listed as target notes for the
  Linkding and PocketBase apps

## Repositories and cases

Default local root: sibling `../examples` directory, or `REPLAY_REAL_REPOS_DIR`.
Each case materializes a fresh disposable copy; the originals are not modified.

| Repo | Cases |
| --- | --- |
| Linkding (Django full-stack bookmark manager) | create bookmark, edit bookmark, remove bookmark, archive bookmark, search redirect, update bookmark state |
| PocketBase (Go monolith with admin UI/SQLite) | health response code, collections API auth |

Linkding variants copy the patched real `bookmarks/views/bookmarks.py` into the
official application image. PocketBase variants patch real Go source files and
rebuild the application from source. Every run builds and boots its own fresh
target, runs Replay with requirement-free generic exploration, and verifies
artifacts and cleanup.

## Run

```sh
bun run evals:real -- --arms black-box
bun run evals:real -- --arms white-box
bun run evals:real -- --arms both
bun run evals:real -- --repo linkding --variant both --arms both
bun run evals:real -- --case real-linkding-create-bookmark --variant bug --keep-work
```

Reports are written to gitignored `data/evals/eval-NNNN/<arms>/report.json`
with a matching `report.md`; `--eval-number N` pins the slot and `--report PATH`
overrides the path. `both` creates two sessions per variant (one black-box, one
white-box); checks verify each arm appeared and both artifacts exist. The
report format is the same as the synthetic benchmark: overall, by category
(repository), difficulty and split, with per-case checks and timings.

## Persistent UI runs and side-by-side comparison

`evals:real:persist` runs the same cases against an already-running Replay
server (default `http://127.0.0.1:4174`), keeps sessions, events and artifacts
and removes each UI target by default so repeated evals do not accumulate
targets in the UI. Pass `--keep-targets` when a target should remain visible.
Each session gets a human-readable `label` such as
`candidate · real-linkding-create-bookmark · bug`; the label is stored only for
the UI and is never included in the agent prompt. Default output is versioned
under `data/evals/eval-NNNN/<arms>/`; use `--arms` for the scenario and
`--eval-number` to pin a slot.

```sh
# restore the old explorer behavior for a baseline run
REPLAY_DISCOVERY_REDESIGN=0 nohup bun run src/server/server.ts >/tmp/replay-baseline.log 2>&1 &

bun run evals:real:persist -- --model opencode/deepseek-v4.1-flash-fast \
  --prefix baseline --parallel 2 --arms both

# restart the server without REPLAY_DISCOVERY_REDESIGN=0 for the candidate
bun run evals:real:persist -- --model opencode/deepseek-v4.1-flash-fast \
  --prefix candidate --parallel 2 --arms both

bun run evals:real:compare -- \
  --baseline data/evals/eval-0001/both/report.json \
  --candidate data/evals/eval-0002/both/report.json \
  --markdown workingdocs/evals-real-ui-compare.md \
  --json workingdocs/evals-real-ui-compare.json
```

The comparison report pairs each case and variant and reports strict pass,
clean pass, bug recall, tokens, duration, confirmed/quarantined findings,
timeouts and how many candidate sessions submitted a validated discovery plan.
