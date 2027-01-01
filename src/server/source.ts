import { spawnSync } from "node:child_process";
import {
  existsSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";
import { assert } from "../manifest.ts";
import { runCapture } from "../proc.ts";
import type { SourceContext } from "./types.ts";

export class SourceContextError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SourceContextError";
  }
}

export interface SourceFileSlice {
  readonly path: string;
  readonly lineCount: number;
  readonly startLine: number;
  readonly endLine: number;
  readonly content: string;
  readonly truncated: boolean;
}

const GIT_TIMEOUT_MS = 5_000;
const GIT_ARGS_LIMIT = 16;
const MAX_GIT_OUTPUT_CHARS = 1_000_000;
const MAX_ERROR_DETAIL_CHARS = 300;
const MAX_BRANCH_CHARS = 200;
const MAX_REVISION_CHARS = 64;
const MAX_REPO_ROOT_CHARS = 500;
const MAX_CHANGED_FILES = 60;
const MAX_DIFF_CHARS = 40_000;
const MAX_DIFF_STAT_CHARS = 2_000;
const MAX_PATH_CHARS = 400;
const MAX_PATH_SEGMENTS = 32;
const MAX_SOURCE_FILE_BYTES = 512_000;
const MAX_SOURCE_LINES = 400;
const MAX_SOURCE_OFFSET = 100_000;
const MAX_SOURCE_LINE_CHARS = 500;
const MAX_SOURCE_CONTENT_CHARS = 24_000;
const SEARCH_TIMEOUT_MS = 10_000;
const SEARCH_MATCHES_MAX = 60;
const SEARCH_LINE_CHARS_MAX = 240;
const BASE_BRANCHES = ["main", "master"] as const;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

function truncateText(value: string, limit: number): string {
  assert(limit > 0, "truncate limit must be positive");
  const bounded = value.length > limit ? `${value.slice(0, limit)}...` : value;
  assert(bounded.length <= limit + 3, "truncated text must stay bounded");
  return bounded;
}

function firstLine(raw: string, label: string, maxChars: number): string {
  assert(maxChars > 0, "first-line limit must be positive");
  const value = raw.split(/\r?\n/)[0]?.trim() ?? "";
  if (value.length === 0 || value.length > maxChars || CONTROL_CHARS.test(value)) {
    throw new SourceContextError(`git returned an invalid ${label}`);
  }
  assert(value.length <= maxChars, `${label} must stay bounded`);
  return value;
}

export function normalizeRepoRootPath(raw: string): string {
  assert(typeof raw === "string", "repository root must be a string");
  const value = raw.trim();
  if (value.length === 0 || value.length > MAX_REPO_ROOT_CHARS) {
    throw new SourceContextError(
      `repository root must be 1 to ${MAX_REPO_ROOT_CHARS} characters`,
    );
  }
  if (!isAbsolute(value) || value.includes("\u0000")) {
    throw new SourceContextError("repository root must be an absolute path");
  }
  const normalized = resolve(value);
  assert(normalized.length > 0, "normalized repository root must not be empty");
  assert(normalized.length <= MAX_REPO_ROOT_CHARS + 1, "normalized path must stay bounded");
  return normalized;
}

function resolveDirectory(rawRoot: string): string {
  const requested = normalizeRepoRootPath(rawRoot);
  if (!existsSync(requested)) {
    throw new SourceContextError(`repository root does not exist: ${requested}`);
  }
  let realRoot: string;
  try {
    realRoot = realpathSync(requested);
  } catch {
    throw new SourceContextError(`repository root cannot be resolved: ${requested}`);
  }
  if (!statSync(realRoot).isDirectory()) {
    throw new SourceContextError(`repository root is not a directory: ${requested}`);
  }
  assert(realRoot.length > 0, "resolved repository root must not be empty");
  assert(existsSync(realRoot), "resolved repository root must exist");
  return realRoot;
}

async function runGit(root: string, args: readonly string[], timeoutMs = GIT_TIMEOUT_MS) {
  assert(root.length > 0, "git needs a repository root");
  assert(args.length > 0 && args.length <= GIT_ARGS_LIMIT, "git args must stay bounded");
  return runCapture(["git", "-C", root, "-c", "core.quotepath=false", ...args], {
    cwd: root,
    env: { GIT_OPTIONAL_LOCKS: "0", GIT_PAGER: "cat", GIT_TERMINAL_PROMPT: "0" },
    timeoutMs,
  });
}

async function gitOutput(
  root: string,
  args: readonly string[],
  label: string,
): Promise<string> {
  assert(label.length > 0, "git command label must not be empty");
  const result = await runGit(root, args);
  if (result.timedOut) {
    throw new SourceContextError(`git ${label} timed out`);
  }
  if (result.code !== 0) {
    const detail = truncateText(
      result.stderr.trim() || result.stdout.trim() || "no output",
      MAX_ERROR_DETAIL_CHARS,
    );
    throw new SourceContextError(`git ${label} failed: ${detail}`);
  }
  assert(result.stdout.length <= MAX_GIT_OUTPUT_CHARS, "git stdout must stay bounded");
  return result.stdout;
}

async function gitOptional(root: string, args: readonly string[]): Promise<string | null> {
  assert(root.length > 0, "optional git query needs a repository root");
  assert(args.length > 0, "optional git query needs arguments");
  const result = await runGit(root, args);
  if (result.timedOut) {
    throw new SourceContextError("git query timed out");
  }
  if (result.code !== 0) {
    return null;
  }
  assert(result.stdout.length <= MAX_GIT_OUTPUT_CHARS, "git stdout must stay bounded");
  return result.stdout;
}

async function verifyWorktreeRoot(realRoot: string): Promise<void> {
  const top = await gitOutput(realRoot, ["rev-parse", "--show-toplevel"], "worktree root");
  const topLine = firstLine(top, "worktree root", 1_000);
  let topReal: string;
  try {
    topReal = realpathSync(topLine);
  } catch {
    throw new SourceContextError("git worktree root cannot be resolved");
  }
  if (topReal !== realRoot) {
    throw new SourceContextError("repository root must be the Git worktree root");
  }
  assert(topReal.length > 0, "worktree root must not be empty");
  assert(topReal === realRoot, "worktree root must match the configured repository");
}

async function readBranch(root: string, revision: string): Promise<string> {
  assert(root.length > 0, "branch lookup needs a repository root");
  assert(revision.length > 0, "branch lookup needs a revision");
  const branchRaw = await gitOptional(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (branchRaw === null) {
    return `detached@${revision}`;
  }
  const branch = firstLine(branchRaw, "branch", MAX_BRANCH_CHARS);
  assert(branch.length <= MAX_BRANCH_CHARS, "branch name must stay bounded");
  return branch;
}

async function detectBaseBranch(root: string): Promise<string | null> {
  assert(root.length > 0, "base branch lookup needs a repository root");
  const remote = await gitOptional(
    root, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"],
  );
  if (remote !== null) return firstLine(remote, "base branch", MAX_BRANCH_CHARS);
  for (const name of BASE_BRANCHES) {
    const ref = `refs/heads/${name}`;
    if (await gitOptional(root, ["show-ref", "--verify", "--quiet", ref]) !== null) return name;
  }
  assert(BASE_BRANCHES.length > 0, "base branch candidates must exist");
  return null;
}

function parseChangedFiles(raw: string): { files: string[]; truncated: boolean } {
  assert(raw.length <= MAX_GIT_OUTPUT_CHARS, "changed files output must stay bounded");
  const files: string[] = [];
  let truncated = false;
  for (const line of raw.split(/\r?\n/)) {
    if (line.trim().length === 0) {
      continue;
    }
    const parts = line.split("\t");
    const path = (parts[parts.length - 1] ?? "").trim();
    if (path.length === 0 || CONTROL_CHARS.test(path)) {
      continue;
    }
    if (files.length >= MAX_CHANGED_FILES) {
      truncated = true;
      break;
    }
    files.push(truncateText(path, MAX_PATH_CHARS));
  }
  assert(files.length <= MAX_CHANGED_FILES, "changed files must stay bounded");
  return { files, truncated };
}

async function readRange(
  root: string,
  baseBranch: string | null,
  dirty: boolean,
): Promise<string> {
  assert(root.length > 0, "diff range lookup needs a repository root");
  const base = baseBranch ?? "HEAD";
  const raw = await gitOutput(root, ["merge-base", base, "HEAD"], "merge base");
  const mergeBase = firstLine(raw, "merge base", MAX_REVISION_CHARS);
  const head = firstLine(await gitOutput(root, ["rev-parse", "HEAD"], "head"), "head", 64);
  assert(mergeBase.length > 0 && head.length > 0, "diff range needs revisions");
  if (mergeBase !== head || dirty) return mergeBase;
  const parent = await gitOptional(root, ["rev-parse", "--verify", "--quiet", "HEAD~1"]);
  return parent === null ? head : firstLine(parent, "parent", MAX_REVISION_CHARS);
}

function cleanGitDiff(raw: string): string {
  assert(raw.length <= MAX_GIT_OUTPUT_CHARS, "raw diff must stay bounded");
  const trimmed = raw.trim();
  assert(trimmed.length <= raw.length, "trimmed diff cannot grow");
  if (trimmed.length === 0) {
    return "";
  }
  return truncateText(trimmed, MAX_DIFF_CHARS);
}

export async function collectSourceContext(
  rawRepoRoot: string,
  requestedBase: string | null = null,
): Promise<SourceContext> {
  assert(rawRepoRoot.length > 0, "source context needs a repository root");
  const root = resolveDirectory(rawRepoRoot);
  await verifyWorktreeRoot(root);
  const revision = firstLine(
    await gitOutput(root, ["rev-parse", "--short", "HEAD"], "revision"),
    "revision",
    MAX_REVISION_CHARS,
  );
  const branch = await readBranch(root, revision);
  const baseBranch = requestedBase ?? await detectBaseBranch(root);
  const status = await gitOutput(
    root, ["status", "--porcelain", "--untracked-files=no"], "status",
  );
  const range = await readRange(root, baseBranch, status.trim().length > 0);
  const changedRaw = await gitOutput(root, ["diff", "--name-status", range], "changed files");
  const parsed = parseChangedFiles(changedRaw);
  const statRaw = await gitOutput(root, ["diff", "--stat", "--no-color", range], "diff stat");
  const diffRaw = await gitOutput(
    root,
    ["diff", "--no-color", "--no-ext-diff", "--unified=3", range],
    "diff",
  );
  const diffStat = truncateText(statRaw.trim(), MAX_DIFF_STAT_CHARS);
  const diff = cleanGitDiff(diffRaw);
  const truncated =
    parsed.truncated ||
    statRaw.trim().length > MAX_DIFF_STAT_CHARS ||
    diffRaw.trim().length > MAX_DIFF_CHARS;
  const dirty = status.trim().length > 0;
  const context: SourceContext = {
    repoRoot: root,
    branch,
    revision,
    baseBranch,
    changedFiles: parsed.files,
    diffStat,
    diff,
    dirty,
    truncated,
  };
  assert(context.repoRoot.length > 0, "source context must have a repository root");
  assert(context.changedFiles.length <= MAX_CHANGED_FILES, "changed files must be bounded");
  return context;
}

function sourceSegments(rawPath: string): string[] {
  if (rawPath.length === 0 || rawPath.length > MAX_PATH_CHARS || rawPath.includes("\u0000")) {
    throw new SourceContextError("source path must be a bounded relative path");
  }
  const normalized = rawPath.replace(/\\/g, "/");
  if (normalized.startsWith("/")) {
    throw new SourceContextError("source path must be relative to the repository root");
  }
  const segments = normalized.split("/");
  if (segments.length > MAX_PATH_SEGMENTS) {
    throw new SourceContextError("source path has too many segments");
  }
  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      throw new SourceContextError("source path must not contain empty or dot segments");
    }
    if (segment.toLowerCase() === ".git") {
      throw new SourceContextError("source path must not access .git");
    }
  }
  assert(segments.length > 0, "source path must have segments");
  assert(segments.every((segment) => segment.length > 0), "source segments must be non-empty");
  return segments;
}

function isTracked(root: string, relative: string): boolean {
  assert(root.length > 0, "a tracked file needs a repository");
  assert(relative.length > 0 && !relative.startsWith("/"), "a tracked file needs a relative path");
  const args = ["--literal-pathspecs", "ls-files", "--error-unmatch", "--", relative];
  const found = spawnSync("git", ["-C", root, ...args], {
    timeout: GIT_TIMEOUT_MS, stdio: "ignore",
  });
  return found.status === 0;
}

function resolveSourceFile(context: SourceContext, rawPath: string): {
  readonly relative: string;
  readonly file: string;
} {
  assert(context.repoRoot.length > 0, "source context needs a repository root");
  const segments = sourceSegments(rawPath);
  const root = context.repoRoot;
  const target = resolve(root, ...segments);
  if (!target.startsWith(root + sep)) {
    throw new SourceContextError("source path must stay inside the repository root");
  }
  if (!existsSync(target)) {
    throw new SourceContextError(`source file not found: ${segments.join("/")}`);
  }
  let realFile: string;
  try {
    realFile = realpathSync(target);
  } catch {
    throw new SourceContextError(`source file cannot be resolved: ${segments.join("/")}`);
  }
  if (!realFile.startsWith(root + sep)) {
    throw new SourceContextError("source symlink must stay inside the repository root");
  }
  if (!isTracked(root, realFile.slice(root.length + 1))) {
    throw new SourceContextError(`source file is not tracked by Git: ${segments.join("/")}`);
  }
  if (!statSync(realFile).isFile()) {
    throw new SourceContextError(`source path is not a file: ${segments.join("/")}`);
  }
  if (statSync(realFile).size > MAX_SOURCE_FILE_BYTES) {
    throw new SourceContextError(`source file exceeds ${MAX_SOURCE_FILE_BYTES} bytes`);
  }
  const relative = segments.join("/");
  assert(relative.length > 0, "source relative path must not be empty");
  assert(realFile.startsWith(root + sep), "source file must stay inside the repository");
  return { relative, file: realFile };
}

export function readSourceFile(
  context: SourceContext,
  rawPath: string,
  offset = 1,
  limit = MAX_SOURCE_LINES,
): SourceFileSlice {
  assert(Number.isInteger(offset) && offset >= 1 && offset <= MAX_SOURCE_OFFSET, "offset bound");
  assert(Number.isInteger(limit) && limit >= 1 && limit <= MAX_SOURCE_LINES, "limit bound");
  const resolved = resolveSourceFile(context, rawPath);
  let raw: string;
  try {
    raw = readFileSync(resolved.file, "utf8");
  } catch {
    throw new SourceContextError(`source file cannot be read: ${resolved.relative}`);
  }
  if (raw.includes("\u0000")) {
    throw new SourceContextError(`source file is binary: ${resolved.relative}`);
  }
  const lines = raw.split(/\r?\n/);
  if (offset > lines.length) {
    throw new SourceContextError("source line offset is past the end of the file");
  }
  const rendered: string[] = [];
  let chars = 0;
  let truncated = false;
  const end = Math.min(lines.length, offset + limit - 1);
  for (let lineNumber = offset; lineNumber <= end; lineNumber += 1) {
    const line = truncateText(lines[lineNumber - 1] ?? "", MAX_SOURCE_LINE_CHARS);
    const row = `${String(lineNumber).padStart(5, " ")}| ${line}`;
    if (chars + row.length + 1 > MAX_SOURCE_CONTENT_CHARS) {
      truncated = true;
      break;
    }
    rendered.push(row);
    chars += row.length + 1;
  }
  if (end < lines.length) {
    truncated = true;
  }
  const startLine = offset;
  const endLine = rendered.length > 0 ? offset + rendered.length - 1 : offset;
  const content = rendered.join("\n");
  assert(content.length <= MAX_SOURCE_CONTENT_CHARS, "source content must stay bounded");
  assert(endLine >= startLine, "source slice end must not precede start");
  return {
    path: resolved.relative,
    lineCount: lines.length,
    startLine,
    endLine,
    content,
    truncated,
  };
}

export async function searchSource(
  context: SourceContext,
  pattern: string,
  pathPrefix: string | null,
): Promise<string> {
  assert(context.repoRoot.length > 0, "source search needs a repository root");
  if (pattern.trim().length === 0 || pattern.length > 200) {
    throw new SourceContextError("search pattern must be 1 to 200 characters");
  }
  const scope = pathPrefix === null ? [] : [sourceSegments(pathPrefix).join("/")];
  const result = await runGit(context.repoRoot, [
    "grep", "-n", "-I", "-i", "-E", "--max-count=8", "-e", pattern, "--", ...scope,
  ], SEARCH_TIMEOUT_MS);
  if (result.timedOut) throw new SourceContextError("source search timed out");
  if (result.code > 1) {
    const reason = truncateText(result.stderr.trim(), 200);
    throw new SourceContextError(`source search failed: ${reason}`);
  }
  const lines = result.stdout.split("\n").filter((item) => item.length > 0);
  if (lines.length === 0) return "No matches.";
  const shown = lines.slice(0, SEARCH_MATCHES_MAX)
    .map((item) => truncateText(item, SEARCH_LINE_CHARS_MAX));
  assert(shown.length <= SEARCH_MATCHES_MAX, "source matches must stay bounded");
  const more = lines.length > shown.length ? `\n(${lines.length - shown.length} more matches)` : "";
  return `${shown.join("\n")}${more}`;
}
