import { assert } from "./manifest.ts";

export interface RunOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

export interface RunResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
  readonly timedOut: boolean;
  readonly aborted?: boolean;
}

const CAPTURE_CHAR_LIMIT = 1_000_000;
const STREAM_FORWARD_LIMIT_BYTES = 1_000_000;

function mergeEnv(extra: Readonly<Record<string, string>> | undefined): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) {
      merged[key] = value;
    }
  }
  for (const [key, value] of Object.entries(extra ?? {})) {
    merged[key] = value;
  }
  return merged;
}

function clampOutput(text: string): string {
  if (text.length <= CAPTURE_CHAR_LIMIT) {
    return text;
  }
  const dropped = text.length - CAPTURE_CHAR_LIMIT;
  return `...[truncated ${dropped} chars]\n${text.slice(-CAPTURE_CHAR_LIMIT)}`;
}

async function forwardToStderr(source: ReadableStream<Uint8Array>): Promise<void> {
  assert(STREAM_FORWARD_LIMIT_BYTES > 0, "stream limit must be positive");
  const reader = source.getReader();
  let forwardedBytes = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) {
      return;
    }
    const remaining = STREAM_FORWARD_LIMIT_BYTES - forwardedBytes;
    if (remaining > 0) {
      process.stderr.write(chunk.value);
      forwardedBytes += chunk.value.byteLength;
    }
  }
}

function isPositiveTimeout(timeoutMs: number): boolean {
  assert(Number.isFinite(timeoutMs), "timeout must be finite");
  assert(timeoutMs > 0, "timeout must be positive");
  return true;
}

function killProcessTree(proc: {
  pid: number;
  kill: (signal?: number | NodeJS.Signals) => void;
}): void {
  assert(proc.pid > 0, "child pid must be positive");
  try {
    const killArgs = ["pkill", "-KILL", "-P", String(proc.pid)];
    Bun.spawnSync(killArgs, { stdout: "ignore", stderr: "ignore" });
  } catch {
    proc.kill("SIGKILL");
    return;
  }
  proc.kill("SIGKILL");
}

export async function runCapture(cmd: readonly string[], options: RunOptions): Promise<RunResult> {
  assert(cmd.length > 0, "command must not be empty");
  isPositiveTimeout(options.timeoutMs);
  const startedAt = performance.now();
  const proc = Bun.spawn([...cmd], {
    cwd: options.cwd,
    env: mergeEnv(options.env),
    stdout: "pipe",
    stderr: "pipe",
  });
  let timedOut = false;
  let aborted = false;
  const timer = setTimeout(() => {
    timedOut = true;
    killProcessTree(proc);
  }, options.timeoutMs);
  const onAbort = (): void => {
    aborted = true;
    killProcessTree(proc);
  };
  if (options.signal?.aborted === true) {
    onAbort();
  } else {
    options.signal?.addEventListener("abort", onAbort, { once: true });
  }
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearTimeout(timer);
  options.signal?.removeEventListener("abort", onAbort);
  assert(code === 0 || code > 0, "exit code must be non-negative");
  return {
    code: timedOut || aborted ? 124 : code,
    stdout: clampOutput(stdout),
    stderr: clampOutput(stderr),
    durationMs: performance.now() - startedAt,
    timedOut,
    ...(aborted ? { aborted: true } : {}),
  };
}

export async function runInherit(
  cmd: readonly string[],
  options: RunOptions & { readonly stream?: "stdout" | "stderr" },
): Promise<RunResult> {
  assert(cmd.length > 0, "command must not be empty");
  isPositiveTimeout(options.timeoutMs);
  const startedAt = performance.now();
  const stream = options.stream ?? "stderr";
  const proc = Bun.spawn([...cmd], {
    cwd: options.cwd,
    env: mergeEnv(options.env),
    stdout: stream === "stderr" ? "pipe" : "inherit",
    stderr: "inherit",
    stdin: "inherit",
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    killProcessTree(proc);
  }, options.timeoutMs);
  const onAbort = (): void => {
    killProcessTree(proc);
  };
  if (options.signal?.aborted === true) {
    onAbort();
  } else {
    options.signal?.addEventListener("abort", onAbort, { once: true });
  }
  if (stream === "stderr") {
    assert(proc.stdout !== undefined, "piped stdout expected");
    await forwardToStderr(proc.stdout);
  }
  const code = await proc.exited;
  clearTimeout(timer);
  options.signal?.removeEventListener("abort", onAbort);
  return {
    code: timedOut ? 124 : code,
    stdout: "",
    stderr: "",
    durationMs: performance.now() - startedAt,
    timedOut,
  };
}
