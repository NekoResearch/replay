import { copyFileSync, existsSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { assert } from "../src/manifest.ts";
import type { EvalDifficulty } from "./types.ts";

export interface EvalServer {
  readonly baseUrl: string;
  readonly token: string;
  readonly model: string | null;
  readonly workDir: string;
  stop(): Promise<void>;
}

export interface EvalApiResponse {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

function repoRoot(): string {
  const root = resolve(import.meta.dir, "..");
  assert(root.length > 0 && existsSync(join(root, "src", "server", "server.ts")), "repo root");
  return root;
}

export function findFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    const timer = setTimeout(() => {
      server.close();
      reject(new Error("timed out finding a free port for eval server"));
    }, 5_000);
    server.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    server.listen(0, "127.0.0.1", () => {
      clearTimeout(timer);
      const address = server.address();
      assert(address !== null && typeof address === "object", "server address must exist");
      const port = address.port;
      server.close(() => resolvePort(port));
    });
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function readStderr(stream: ReadableStream<Uint8Array> | undefined): Promise<string> {
  if (stream === undefined) {
    return "";
  }
  try {
    const text = await new Response(stream).text();
    return text.slice(-2_000);
  } catch {
    return "";
  }
}

async function waitForHealth(
  baseUrl: string,
  token: string,
  proc: Bun.Subprocess,
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  const headers = { authorization: `Bearer ${token}` };
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseUrl}/api/health`, {
        headers,
        signal: AbortSignal.timeout(1_000),
      });
      if (response.ok) {
        const body = await response.json();
        assert(typeof body === "object" && body !== null, "health response must be an object");
        return body as Record<string, unknown>;
      }
    } catch {
      void 0;
    }
    if (proc.exitCode !== null) {
      break;
    }
    await sleep(100);
  }
  const stderr = await readStderr(proc.stderr as ReadableStream<Uint8Array> | undefined);
  throw new Error(`eval server failed to start: ${stderr}`);
}

function serverEnv(
  root: string,
  workDir: string,
  options: {
    readonly keepWork?: boolean;
    readonly maxActive?: number;
    readonly freshMax?: number;
    readonly plannerMax?: number;
  },
  port: number,
  token: string,
): Record<string, string | undefined> {
  const sessionsDir = join(workDir, "sessions");
  const targetsFile = join(workDir, "targets.json");
  const cacheFile = join(workDir, "models-cache.json");
  mkdirSync(sessionsDir, { recursive: true });
  const repoCache = join(root, "data", "web-models-cache.json");
  if (existsSync(repoCache)) {
    copyFileSync(repoCache, cacheFile);
  }
  const env: Record<string, string | undefined> = {
    ...process.env,
    REPLAY_WEB_PORT: String(port),
    REPLAY_WEB_HOST: "127.0.0.1",
    REPLAY_WEB_DATA_DIR: sessionsDir,
    REPLAY_WEB_TARGETS_FILE: targetsFile,
    REPLAY_WEB_MODEL_CACHE_FILE: cacheFile,
    REPLAY_API_TOKEN: token,
    REPLAY_WEB_MAX_ACTIVE: String(options.maxActive ?? 5),
    REPLAY_FRESH_TARGETS_MAX: String(options.freshMax ?? 4),
    REPLAY_PLANNER_MAX_DIRECTIONS: String(options.plannerMax ?? 4),
    EVAL_ROLE_USER: "ada",
    EVAL_ROLE_PASS: "pw",
  };
  const settingsFile = join(root, "data", "web-settings.json");
  if (existsSync(settingsFile)) {
    env["REPLAY_WEB_SETTINGS_FILE"] = settingsFile;
  }
  assert(env["REPLAY_API_TOKEN"] === token, "eval server token must be bound");
  return env;
}

export async function startEvalServer(options: {
  readonly repo?: string;
  readonly keepWork?: boolean;
  readonly maxActive?: number;
  readonly freshMax?: number;
  readonly plannerMax?: number;
} = {}): Promise<EvalServer> {
  const root = options.repo ?? repoRoot();
  const workDir = mkdtempSync(join(tmpdir(), "replay-evals-"));
  const port = await findFreePort();
  const token = `eval-${crypto.randomUUID()}`;
  const env = serverEnv(root, workDir, options, port, token);
  const proc = Bun.spawn(["bun", "run", "src/server/server.ts"], {
    cwd: root,
    env,
    stdout: "ignore",
    stderr: "pipe",
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  let health: Record<string, unknown>;
  try {
    health = await waitForHealth(baseUrl, token, proc, 15_000);
  } catch (error) {
    proc.kill("SIGKILL");
    if (options.keepWork !== true) {
      rmSync(workDir, { recursive: true, force: true });
    }
    throw error;
  }
  const model = typeof health["model"] === "string" ? health["model"] : null;
  assert(model === null || model.length > 0, "eval server model must be bounded");
  return {
    baseUrl,
    token,
    model,
    workDir,
    stop: async () => {
      proc.kill("SIGTERM");
      await Promise.race([proc.exited, sleep(3_000)]);
      if (proc.exitCode === null) {
        proc.kill("SIGKILL");
      }
      if (options.keepWork !== true) {
        rmSync(workDir, { recursive: true, force: true });
      }
    },
  };
}

export async function evalApi(
  server: EvalServer,
  method: string,
  path: string,
  body?: unknown,
): Promise<EvalApiResponse> {
  assert(method.length > 0 && path.startsWith("/api/"), "eval API call needs method and path");
  const headers: Record<string, string> = {
    authorization: `Bearer ${server.token}`,
  };
  if (body !== undefined) {
    headers["content-type"] = "application/json";
  }
  const response = await fetch(`${server.baseUrl}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await response.text();
  let parsed: unknown = {};
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { raw: text.slice(0, 500) };
    }
  }
  assert(typeof parsed === "object" && parsed !== null, "eval API response must be an object");
  return { status: response.status, body: parsed as Record<string, unknown> };
}

export function defaultSteps(difficulty: EvalDifficulty): number {
  if (difficulty === "easy") return 4;
  if (difficulty === "medium") return 5;
  if (difficulty === "hard") return 6;
  return 8;
}

export function defaultTimeoutMs(difficulty: EvalDifficulty, mode = "verify"): number {
  if (mode === "discover") {
    return difficulty === "easy" || difficulty === "medium" ? 150_000 : 210_000;
  }
  if (difficulty === "easy" || difficulty === "medium") return 180_000;
  return 240_000;
}
