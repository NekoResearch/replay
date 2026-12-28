# Eval benchmark audit

Audited 2026-12-28 before first push of the eval suites.

## Checks performed

`bun run evals:audit` materializes every clean and bug fixture and asserts:

- synthetic discovery profiles are identical across clean/bug, contain zero
  claims, and no repo-visible file contains the case id or fixture source
- synthetic clean/bug repos are byte-identical except differential version.txt,
  and contain only manifest, Dockerfile/Compose, profile, version and empty
  claim profile
- real Linkding/PocketBase clean/bug repos differ only in the single patched
  source file; profiles have zero claims; repos have one fresh commit and no
  patch history
- fixture paths are opaque (`eval-<random>`) and target names/instructions do
  not expose case ids, titles or variants
- real instruction and target description contain no flow/bug hints
- manifest ids are anonymized hashes and synthetic target names are generic

## Fixes made after audit

1. Target names previously used case ids (`real-linkding-create-bookmark`,
   `backend-ping`) and were included in the agent prompt target line. They are
   now generic (`Evaluation target`) or the real app name (`Linkding`,
   `PocketBase`).
2. Temporary repo paths previously included case id and variant
   (`.../real-linkding-create-bookmark-bug`) and appeared in source-context and
   read-file errors. Paths are now opaque random `eval-...` directories.
3. Synthetic manifest ids/names leaked scenario names (`eval-backend-ping`).
   They are now hashed ids and generic names.
4. Real profile audit accounts for setup-only profiles with no `claims` key.
5. Differential clean/bug repos legitimately differ in `version.txt` (the app
   version under test); the audit allows exactly that file difference.

## Known benchmark caveats (not correctness leaks)

- Synthetic discovery is **requirement-guided** (a natural-language requirement
  is supplied, no claims/oracles) while real-codebase discovery is open-ended.
  Compare them as separate tracks, not one ranking.
- Real runs are slower because fresh Linkding boot/reset takes ~10s and
  PocketBase Go bug variants rebuild for ~2 minutes; avoid parallel groups when
  collecting an official score because model/build contention causes timeouts
  and target health failures.
- Budget-exhausted runs are currently strict failures even when a confirmed
  finding exists; keep tracking confirmed-finding count separately in reports.
