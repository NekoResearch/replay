# Replay engineering notes

This is a first-principles rewrite. `../replay-old` is reference only; do not import its code or conventions.

## Mandatory agent rules

These rules are strict. Follow them on every task. Do not skip them without explicit user permission.

### TigerStyle is mandatory for all code

- Before writing, changing or reviewing any code, load the `tigerstyle` skill with `skill({ id: "tigerstyle" })` and read it in full. Fallback path: `~/.claude/skills/synced/fcb1b0b7-a93e-4ef7-9dd1-17a28e4e04ca_5acc0394-b14e-480c-9c5c-7d7c2dcf7376/tigerstyle/SKILL.md`.
- Apply it to every file in this repo: source, tests, scripts and configs.
- Priority order is safety, then performance, then experience. State the tradeoff when they conflict.
- Bound every loop, queue, buffer, retry, timeout, argv list, response read and resource. Every bound has a numeric limit.
- Every non-trivial function carries assertions for preconditions, postconditions or invariants. Average at least two assertions per function.
- Functions are at most 70 lines. Lines are at most 100 columns. Control flow is flat and explicit. No recursion.
- No comments in code. Documentation belongs in `docs/`, `README.md` or `AGENTS.md`, not in source comments. Assertion messages and error messages explain checks.
- Zero unnecessary dependencies. Every runtime or dev dependency exception is recorded in `DEPENDENCIES.md`.
- Validate untrusted input at system boundaries, then trust the parsed types internally. Use clean typed errors (`TargetError`, `UsageError`, `ManifestError`) for operating errors. Assertion failures are programmer errors and may crash with a stack trace.
- A change that violates a rule is not done. Before claiming completion run `bunx tsc --noEmit`, `bun test`, and a check for lines over 100 columns, functions over 70 lines and missing assertions in touched files.

### Git worktrees always use supertree

- Whenever a task needs a Git worktree, branch isolation for parallel agents, a warm dependency clone or an isolated checkout, use the `supertree` CLI. Do not use `git worktree add`, ad hoc clones or branch switching in the shared checkout for parallel work.
- Load the `supertree` skill before use and confirm `supertree version` runs. If the binary is missing, build it from the supertree repo or report the blocker; do not fall back to `git worktree add`.
- Initialize once per repo with a base branch and warm step, for example `supertree init --base main --pool 2 --warm "bun install"`.
- Create a worktree with `supertree new <branch>` and capture the printed path, for example `wt="$(supertree new feature/name)"`. Work inside that path.
- Inspect with `supertree ls` and clean up with `supertree rm <name>` when finished. Never delete a worktree with raw `rm -rf` or `git worktree remove`.

### Bug reporting for supertree

- Any bug found in supertree while doing work in this project must be filed as a GitHub issue with full details in the supertree repo `NekoResearch/supertree`. Do not silently work around it and move on.
- Search for duplicates first: `gh issue list -R NekoResearch/supertree --state all --search "<keywords>"`.
- File with `gh issue create -R NekoResearch/supertree --title "<short title>" --body "<details>"`.
- The issue body must include: summary, impact, exact reproduction steps and commands, expected behavior, actual behavior with verbatim output, `supertree version`, OS and architecture, repository/branch/commit context, relevant logs or stack traces, and the workaround used.
- Bugs in this project (replay) are fixed here in the same change with a regression test, not filed in the supertree repo.

## Project notes

- The domain unit is the **target**: one disposable, hermetic deployment of an app behind a single entry URL. Manifest at `<root>/.replay/target.json`, authored files under `<root>/.replay/target/`, runtime state under `<root>/.replay/.state/target/`.
- `src/manifest.ts` is the only place that parses untrusted JSON; internal code trusts the typed `TargetManifest`.
- `src/target.ts` is the Docker runtime. Keep the lifecycle idempotent: `up` converges an instance to the current revision and mode, `reset` recreates on the same port and mode from the built image, `down` removes containers, volumes and state. `src/lock.ts` serializes concurrent operations on the same instance and on an image build.
- Modes toggle services with compose profiles and env overrides. `services` is the machine-readable inventory with role and kind; `gaps` records what is stubbed or missing. `skills/replay-target/references/stack-pattern.md` is the canonical full-stack layout.
- Observability contract: every service receives `REPLAY_*` metadata env and a bind-mounted telemetry dir (`/replay/telemetry` default). `src/telemetry.ts` owns prep, runtime lifecycle events, bounded tail reads and filtering. `replay telemetry` is the read surface; `down` keeps telemetry, starting or resetting clears it.
- Exploration engine: `src/qa/`. The design is `docs/design/charter-loop.md`; read it before changing the engine. `notebook.ts` holds the only shared state and changes through pure functions, `turn-loop.ts` runs one bounded agent, `mission.ts` runs the worker pool, `roles.ts` holds the prompts. The model never decides the verdict. Do not add templates, fixed suites or app-specific hints.
- Check lane: `src/verifier/` runs authored claims and saved regressions without a model, for `replay check` and beside `bootstrap`, `commit` and `pr` sessions. `scenario-runner.ts` is the only code that replays steps.
- Black-box sessions never receive source, diff or source tools, in the prompt, the record or the events. Text typed into password-like fields never reaches events, reports or regressions.
- Replay web app: Bun server in `src/server/` (`replay web` or `bun run web` on `127.0.0.1:4174`) and Vite React UI in `web/` using the Evaris design system in `web/src/components/ui`, `web/src/styles.css` and `web/src/platform/`. `session-request.ts` parses a request, `manager.ts` owns the queue and lifecycle, `session-run.ts` runs one session. Targets persist in `data/web-targets.json`, sessions under `data/web-sessions` with the notebook in `agent-state.json`. `web/src/session.ts` normalises records written by older versions. Build with `bun run build:web`; verify with `bun run typecheck` and a live session.
- Provider keys and the default model live in `data/web-settings.json` mode 0600; never return raw keys. The provider registry, live catalog and model construction are in `src/server/providers.ts`. Coding agents connect through the `replay` CLI over the same HTTP API; use `replay run ... --wait --json`. Active sessions come from `REPLAY_WEB_MAX_ACTIVE` (default 5).
- Bound every wait and resource: readiness timeout comes from the manifest, Docker queries use fixed timeouts, containers get CPU, memory, pid and stop-timeout limits.
- `replay` is installed at `~/.local/bin/replay` (symlink to `bin/replay`); the `replay-target` skill lives at `skills/replay-target/SKILL.md` and is symlinked into `~/.config/opencode/skills/`. `replay skill install` copies the bundled skill into agent skill directories.
- The package `@nekoresearch/replay` ships `bin/`, `dist/`, `src/`, `web/dist/`, `skills/` and docs; `bun run build` produces both `dist/replay.js` and `web/dist/`. Source checkouts use `data/`, installed packages use `~/.replay/data/` unless overridden.
- Verify every change with `bunx tsc --noEmit`, `bun test`, and the real CLI against a target. `replay verify --root <dir>` is the proof loop.
- The Excalidraw example lives at `../examples/excalidraw` with its target at `.replay/target.json` and `.replay/target/Dockerfile`.
