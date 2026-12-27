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
- the repository source is attached because it is the actual codebase under
  test, and the target credentials needed to sign in are listed as target notes
  for the Linkding app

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
bun run evals:real -- --report evals/reports/real-full.json
bun run evals:real -- --repo linkding --variant both
bun run evals:real -- --case real-linkding-create-bookmark --variant bug --keep-work
```

The report format is the same as the synthetic benchmark: overall, by category
(repository), difficulty and split, with per-case checks and timings.
