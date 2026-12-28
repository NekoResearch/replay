import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, resolveMode, type TargetManifest } from "../manifest.ts";
import { runCapture } from "../proc.ts";
import { readInstanceState, readManifest, targetPaths, type TargetPaths } from "../state.ts";
import { buildTarget, downTarget, upTarget } from "../target.ts";
import { fetchHttpOracle } from "./http-oracle.ts";
import type { HttpOracleResponse } from "./oracle.ts";

export interface BaseProbeOptions {
  readonly root: string;
  readonly baseRef: string;
  readonly modeId: string | null;
}

const BASE_REF_PATTERN = /^[A-Za-z0-9._/@{}^~-]{1,100}$/;
const GIT_TIMEOUT_MS = 30_000;
const TAR_TIMEOUT_MS = 30_000;
const COMMIT_PATTERN = /^[0-9a-f]{40}$/;
const INSTANCE_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;
const ERROR_CHARS_MAX = 300;

function errorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  assert(raw.length >= 0, "base probe error length must be non-negative");
  return raw.length > ERROR_CHARS_MAX ? `${raw.slice(0, ERROR_CHARS_MAX)}...` : raw;
}

function baseInstanceName(workDir: string): string {
  assert(workDir.length > 0, "base probe work dir must not be empty");
  const digest = createHash("sha256").update(workDir).digest("hex").slice(0, 10);
  const name = `base-${digest}`;
  assert(INSTANCE_PATTERN.test(name), "base probe instance name must be valid");
  return name;
}

async function resolveBaseCommit(root: string, baseRef: string): Promise<string> {
  assert(root.length > 0, "base probe needs a target root");
  assert(BASE_REF_PATTERN.test(baseRef), "base probe ref must be safe");
  if (baseRef.startsWith("-")) {
    throw new Error("base probe ref must not start with a dash");
  }
  const result = await runCapture(
    ["git", "-C", root, "rev-parse", "--verify", `${baseRef}^{commit}`],
    { timeoutMs: GIT_TIMEOUT_MS },
  );
  if (result.code !== 0) {
    throw new Error(`base ref "${baseRef}" could not be resolved`);
  }
  const commit = result.stdout.trim();
  if (!COMMIT_PATTERN.test(commit)) {
    throw new Error(`base ref "${baseRef}" did not resolve to a full commit id`);
  }
  assert(COMMIT_PATTERN.test(commit), "base commit id must be canonical");
  return commit;
}

async function extractCommit(root: string, commit: string, workDir: string): Promise<string> {
  assert(root.length > 0 && workDir.length > 0, "base extract needs root and work dir");
  const archive = join(workDir, "base.tar");
  const repoDir = join(workDir, "repo");
  mkdirSync(repoDir, { recursive: true });
  const archived = await runCapture(
    ["git", "-C", root, "archive", "--format=tar", `--output=${archive}`, commit],
    { timeoutMs: GIT_TIMEOUT_MS },
  );
  if (archived.code !== 0) {
    throw new Error("git archive of base commit failed");
  }
  const extracted = await runCapture(["tar", "-xf", archive, "-C", repoDir], {
    timeoutMs: TAR_TIMEOUT_MS,
  });
  if (extracted.code !== 0) {
    throw new Error("tar extraction of base commit failed");
  }
  assert(repoDir.length > 0, "base repo directory must not be empty");
  return repoDir;
}

export class BaseTargetProbe {
  private readonly options: BaseProbeOptions;
  private workDir: string | null = null;
  private paths: TargetPaths | null = null;
  private manifest: TargetManifest | null = null;
  private instance: string | null = null;
  private entryUrl: string | null = null;
  private failedReason: string | null = null;

  constructor(options: BaseProbeOptions) {
    assert(options.root.length > 0, "base probe root must not be empty");
    assert(options.baseRef.length > 0, "base probe ref must not be empty");
    this.options = options;
  }

  get error(): string | null {
    return this.failedReason;
  }

  async provision(): Promise<boolean> {
    assert(this.workDir === null, "base probe can provision only once");
    try {
      const root = this.options.root;
      const commit = await resolveBaseCommit(root, this.options.baseRef);
      const workDir = mkdtempSync(join(tmpdir(), "replay-base-"));
      this.workDir = workDir;
      const repoDir = await extractCommit(root, commit, workDir);
      const paths = targetPaths(repoDir);
      const manifest = readManifest(paths);
      const mode = resolveMode(manifest, this.options.modeId);
      this.paths = paths;
      this.manifest = manifest;
      await buildTarget(paths, manifest);
      const name = baseInstanceName(workDir);
      this.instance = name;
      const up = await upTarget(paths, manifest, {
        name,
        port: null,
        skipBuild: true,
        mode: mode.id,
      });
      this.entryUrl = up.state.entryUrl;
      assert(this.entryUrl.length > 0, "base probe entry URL must not be empty");
      return true;
    } catch (error) {
      this.failedReason = errorMessage(error);
      await this.close();
      return false;
    }
  }

  async fetchBase(path: string): Promise<HttpOracleResponse | null> {
    assert(path.startsWith("/"), "base probe path must be absolute");
    if (this.entryUrl === null) {
      return null;
    }
    return fetchHttpOracle(this.entryUrl, path);
  }

  async close(): Promise<void> {
    const paths = this.paths;
    const manifest = this.manifest;
    const instance = this.instance;
    this.entryUrl = null;
    this.instance = null;
    this.paths = null;
    this.manifest = null;
    if (paths !== null && manifest !== null && instance !== null) {
      try {
        if (readInstanceState(paths, instance) !== null) {
          await downTarget(paths, manifest, { name: instance, all: false });
        }
      } catch {
        void paths;
      }
    }
    const workDir = this.workDir;
    this.workDir = null;
    if (workDir !== null) {
      rmSync(workDir, { recursive: true, force: true });
    }
    assert(this.workDir === null, "base probe work dir must be cleared");
    assert(this.entryUrl === null, "base probe entry URL must be cleared");
  }
}
