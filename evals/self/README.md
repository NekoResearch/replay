# Replay self-QA

Replay verifies itself through the same product loop as any other target.

## Topology

- **Outer Replay**: the normal Replay server (`http://127.0.0.1:4174`), agent loop,
  referee, artifacts and UI.
- **Inner Replay**: a fresh Docker target built from the repository's own
  `.replay/target.json` and `.replay/target/Dockerfile`. It runs with isolated
  data under `/tmp/replay-self-data`, no provider keys and no Chromium, so it
  cannot recurse into nested agent runs.

## Layers

1. **Lifecycle proof** (`replay verify --root .`): build the image, boot the
   inner Replay, probe `/api/health`, reset it fresh, probe again, destroy it.
2. **Deterministic claims** (`replay check --root .`): the model-free check
   runner boots the inner target once and evaluates the 15 claims in
   `.replay/target/verify.json` through the shared referee, writing the standard
   evidence artifacts and returning `0` on pass. `bun run evals:self -- --mode
   claims` exercises the same claims through an outer Replay session and agent
   loop instead.
3. **Discovery** (`bun run evals:self -- --mode discovery`): a temporary copy of
   the runtime source is created as a fresh target with an empty verification
   profile. The outer agent explores the inner Replay as a black-box app; the
   referee replays any confirmed finding from fresh state. The target copy is
   removed unless `--keep-work` is passed.

## Usage

```sh
# One-time or after source changes
bun run build:web

# Lifecycle proof of the self target
bun run replay -- verify --root . --json

# Model-free deterministic claims and stored regressions
bun run replay -- check --root . --json

# Agent-backed claims and/or discovery through the running server
bun run evals:self -- --mode claims --report workingdocs/selfqa-claims.json
bun run evals:self -- --mode discovery --report workingdocs/selfqa-discovery.json
bun run evals:self -- --mode both --label selfqa-2026-12-28
```

`evals:self` uses `--model opencode/deepseek-v4.1-flash` by default and accepts
`--server`, `--model`, `--label`, `--timeout-ms`, `--report` and `--keep-work`.
The server must already have a provider key configured for the outer model; the
inner target never receives that key.
