# Dependencies

Core target runtime code under `src/` outside `src/server/` has zero npm dependencies. Every runtime and development exception is listed here.

## Runtime requirements

- **Bun 1.5+**: runs the TypeScript CLI directly and provides `Bun.spawn`, `Bun.spawnSync` and `bun:test`. Chosen over adding a build step or node runner dependency.
- **Docker Engine with Compose v2**: the target runtime for container and compose targets. Required by design for the first runtime; a remote or microVM runtime will replace it behind the target contract.
- **OpenCode CLI**: not required for Replay web runs. Web agents execute directly in Replay with the Vercel AI SDK and Replay-managed provider keys. OpenCode is only one of the external coding-agent harnesses that can call the `replay` CLI through the HTTP API.
- **git**: optional, used to tag dockerfile images by short revision. Missing git falls back to the `nogit` tag.
- **pkill**: best-effort child-tree kill on process timeout. Missing `pkill` still sends SIGKILL to the direct child.
- **POSIX host**: macOS or Linux. Windows is not supported.

## Development dependencies

- **typescript**: type checking only, dev dependency.
- **@types/bun**: Bun API types for type checking, dev dependency.

## Runtime npm packages

The published package includes the local server, so these dependencies are runtime `dependencies` in `package.json`. Frontend-only packages stay in `devDependencies` because the web UI is bundled into `web/dist` before publish.

- **ai** (`7.x`) with **zod** (`4.x`): Vercel AI SDK agent loop, tool calling and structured tool schemas for web runs. Chosen as the in-process agent runtime so Replay owns provider keys, tools, checkpoints and session events without a local CLI dependency.
- **@ai-sdk/openai**, **@ai-sdk/anthropic**, **@ai-sdk/google**, **@ai-sdk/openai-compatible**: provider adapters for the built-in provider registry and live model listing.
- **playwright-core** (`1.66.0`): headless Chromium control for driving targets and capturing screenshots, traces and video.
- **Web UI packages** in `package.json` (React, Radix UI, Tailwind, lucide-react, Geist font, class-variance-authority, clsx, tailwind-merge, tw-animate-css): the Vite React frontend copied from the Evaris design system. Frontend-only and bundled by `bun run build:web`.
