# Development

## Install organization skills

Organization-wide development skills live at https://github.com/NekoResearch/skills:

- `tigerstyle`: mandatory engineering rules for code written in this repo. See `AGENTS.md`.
- `supertree`: worktree workflow for isolated branches and parallel agents. See `AGENTS.md`.

Install them into your agent with the `skills` CLI:

```sh
npx skills add NekoResearch/skills --skill tigerstyle --global
npx skills add NekoResearch/skills --skill supertree --global
```

Install all organization skills at once:

```sh
npx skills add NekoResearch/skills --global
```

Target a specific agent:

```sh
npx skills add NekoResearch/skills --skill tigerstyle --global --agent opencode
npx skills add NekoResearch/skills --skill supertree --global --agent claude-code
```

Omit `--global` inside a project to install into the project's `.claude/skills` or `.opencode/skills` directory instead.

Manual install:

```sh
git clone https://github.com/NekoResearch/skills.git
mkdir -p ~/.claude/skills ~/.config/opencode/skills
cp -R skills/skills/tigerstyle ~/.claude/skills/tigerstyle
cp -R skills/skills/supertree ~/.claude/skills/supertree
cp -R skills/skills/tigerstyle ~/.config/opencode/skills/tigerstyle
cp -R skills/skills/supertree ~/.config/opencode/skills/supertree
```

The `supertree` skill also requires the `supertree` binary on `PATH` (`supertree version`). Build it from https://github.com/NekoResearch/supertree if missing.

## Replay web app

```sh
bun install
bun run build:web
bun run web
# open http://127.0.0.1:4174
```

Set `ZAI_API_KEY` or `OPENROUTER_API_KEY` before starting the server, or add a provider key in
the Settings page. In a source checkout, the first server start seeds a `Self host` target
pointing at the local app when `data/web-targets.json` does not exist. See `README.md` for
provider, port, concurrency and data directory overrides, and use
`replay run --url <target> --instruction <text> --directions 2 --wait --json` to drive the
web app from a coding agent.

## Local checks

Requires Bun 1.1+ and Docker with Compose v2 reachable from the shell.

```sh
bun install
bunx tsc --noEmit
bun test
replay verify --root ../examples/excalidraw
```

`replay` is `bin/replay`; it is installed on this machine as a symlink in `~/.local/bin/replay`.
