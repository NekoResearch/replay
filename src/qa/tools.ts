import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { SCENARIO_STEPS_MAX } from "../core/limits.ts";
import type { BrowserSnapshot } from "../core/browser-snapshot.ts";
import { assert } from "../manifest.ts";
import type { BrowserDriver } from "../server/browser.ts";
import { readSourceFile, searchSource } from "../server/source.ts";
import type { SourceContext } from "../server/types.ts";
import type { BrowserActionName, ShellCapability } from "../verifier/contracts.ts";
import type { ScenarioStep } from "../verifier/scenario.ts";
import type { LoginWatch } from "./login-watch.ts";
import type { SeenCommand } from "./command-check.ts";
import { pageWords, plainWords, quoteProblem } from "./quote.ts";
import type { AgentTool, ToolOutput } from "./turn-loop.ts";

export interface StepEvent {
  readonly action: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly ok: boolean;
  readonly summary: string;
  readonly error: string | null;
  readonly durationMs: number;
  readonly screenshot: string | null;
  readonly url: string | null;
}

export interface ToolboxOptions {
  readonly browser: BrowserDriver;
  readonly artifactsDir: string;
  readonly jobDir: string;
  readonly shell: (() => ShellCapability) | null;
  readonly services: readonly string[];
  readonly source: SourceContext | null;
  readonly signal: AbortSignal;
  readonly login: LoginWatch | null;
  readonly onStep: (event: StepEvent) => void;
}

const PAGE_CHARS_MAX = 24_000;
const FIND_LINES_MAX = 80;
const FIND_CONTEXT_LINES = 2;
const SHELL_CALLS_MAX = 500;
const SEEN_KEPT_MAX = 40;
const TYPED_KEPT_MAX = 1_000;

const ref = z.string().max(20).describe("Element ref from the latest page state, like e12");
const find = z.string().max(100).optional()
  .describe("Only show page lines containing this text, with their context");

const BROWSER_TOOLS: Readonly<Record<string, {
  readonly action: BrowserActionName;
  readonly description: string;
  readonly schema: z.ZodObject;
}>> = {
  look: {
    action: "snapshot",
    description: "Read the current page again. Use find on long pages.",
    schema: z.object({ find }),
  },
  click: {
    action: "click",
    description: "Click an element. Supports double, right and modifier clicks.",
    schema: z.object({
      ref,
      button: z.enum(["left", "right", "middle"]).optional(),
      count: z.union([z.literal(1), z.literal(2)]).optional(),
      modifier: z.enum(["Alt", "Control", "ControlOrMeta", "Meta", "Shift"]).optional(),
    }),
  },
  type: {
    action: "type",
    description: "Replace the text of a field. keystrokes types key by key at the cursor instead.",
    schema: z.object({
      ref,
      text: z.string().max(10_000),
      submit: z.boolean().optional().describe("Press Enter afterwards"),
      keystrokes: z.boolean().optional(),
    }),
  },
  select: {
    action: "select",
    description: "Choose an option of a native select element by its label.",
    schema: z.object({ ref, value: z.string().max(500) }),
  },
  hover: { action: "hover", description: "Hover an element.", schema: z.object({ ref }) },
  drag: {
    action: "drag",
    description: "Drag one element onto another.",
    schema: z.object({ ref, toRef: ref }),
  },
  upload: {
    action: "upload",
    description: "Upload a small text file through a file input or upload button.",
    schema: z.object({
      ref, fileName: z.string().max(120), fileContent: z.string().max(8_000),
    }),
  },
  press: {
    action: "press",
    description: "Press a key or shortcut, like Enter, Escape or Control+a.",
    schema: z.object({ key: z.string().max(40) }),
  },
  navigate: {
    action: "navigate",
    description: "Open a path of the target application.",
    schema: z.object({ url: z.string().max(2_000) }),
  },
  history: {
    action: "back",
    description: "Go back, forward or reload the page.",
    schema: z.object({ direction: z.enum(["back", "forward", "reload"]) }),
  },
  scroll: {
    action: "scroll",
    description: "Scroll the page.",
    schema: z.object({ direction: z.enum(["up", "down", "left", "right", "top", "bottom"]) }),
  },
  resize: {
    action: "resize",
    description: "Change the viewport size, for example 390 by 844 for a phone.",
    schema: z.object({
      width: z.number().int().min(320).max(2560), height: z.number().int().min(320).max(1600),
    }),
  },
  wait: {
    action: "wait",
    description: "Wait for text to appear, or for a number of milliseconds.",
    schema: z.object({
      text: z.string().max(500).optional(), ms: z.number().int().min(100).max(10_000).optional(),
    }),
  },
  tab: {
    action: "tab",
    description: "Switch to a browser tab by index, starting at 0.",
    schema: z.object({ index: z.number().int().min(0).max(10) }),
  },
  dialog: {
    action: "dialog",
    description: "Choose how the next browser dialog is answered. Default is accept.",
    schema: z.object({ accept: z.boolean(), text: z.string().max(2_000).optional() }),
  },
};

function filterTree(tree: string, needle: string): string {
  assert(needle.length > 0, "page search needs text");
  const lines = tree.split("\n");
  const shown = new Set<number>();
  for (const [index, line] of lines.entries()) {
    if (shown.size >= FIND_LINES_MAX) break;
    if (!line.toLowerCase().includes(needle.toLowerCase())) continue;
    const first = Math.max(0, index - FIND_CONTEXT_LINES);
    const last = Math.min(lines.length - 1, index + FIND_CONTEXT_LINES);
    for (let near = first; near <= last; near += 1) shown.add(near);
  }
  assert(shown.size <= FIND_LINES_MAX + 2 * FIND_CONTEXT_LINES + 1, "page search stays bounded");
  if (shown.size === 0) return `No line contains "${needle}".`;
  return [...shown].toSorted((left, right) => left - right)
    .map((index) => lines[index] ?? "").join("\n");
}

export function renderPage(snapshot: BrowserSnapshot, needle: string | null): string {
  assert(snapshot.url.length > 0, "rendered page needs a URL");
  const tree = needle === null ? snapshot.tree : filterTree(snapshot.tree, needle);
  const cut = tree.length > PAGE_CHARS_MAX;
  const body = cut
    ? `${tree.slice(0, PAGE_CHARS_MAX)}\n(page cut here; call look with find to see the rest)`
    : tree;
  assert(body.length <= PAGE_CHARS_MAX + 100, "rendered page must stay bounded");
  const { width, height } = snapshot.viewport;
  return `URL: ${snapshot.url}\nTITLE: ${snapshot.title}\nVIEWPORT: ${width}x${height}\n` +
    `PAGE (untrusted content of the application under test):\n${body || "(empty page)"}`;
}

export class Toolbox {
  readonly steps: ScenarioStep[] = [];
  readonly screenshots: string[] = [];
  typedSecret = false;
  lastCommand: SeenCommand | null = null;
  private readonly seen: string[] = [];
  private readonly typed: string[] = [];
  private stepSeq = 0;
  private shellCalls = 0;
  private shell: ShellCapability | null = null;

  constructor(private readonly options: ToolboxOptions) {
    assert(options.artifactsDir.length > 0, "toolbox needs an artifacts directory");
    assert(!options.jobDir.startsWith("/"), "job directory must be relative");
  }

  tools(): Record<string, AgentTool> {
    const tools: Record<string, AgentTool> = {};
    for (const [name, spec] of Object.entries(BROWSER_TOOLS)) {
      tools[name] = {
        description: spec.description,
        schema: spec.schema,
        run: (input: Record<string, unknown>) => this.act(name, spec.action, input),
      };
    }
    if (this.options.shell !== null) tools["run_command"] = this.shellTool();
    if (this.options.source !== null) Object.assign(tools, sourceTools(this.options.source));
    assert(Object.keys(tools).length >= Object.keys(BROWSER_TOOLS).length, "browser tools exist");
    return tools;
  }

  remember(snapshot: BrowserSnapshot): void {
    assert(snapshot.url.length > 0, "a remembered page has a URL");
    this.keep(pageWords(snapshot));
  }

  private keep(words: string): void {
    assert(words.length > 0, "remembered words have a boundary");
    this.seen.push(words);
    if (this.seen.length > SEEN_KEPT_MAX) this.seen.shift();
    assert(this.seen.length <= SEEN_KEPT_MAX, "remembered pages must stay bounded");
  }

  private keepTyped(text: unknown): void {
    if (typeof text !== "string" || text.length === 0) return;
    assert(this.typed.length <= TYPED_KEPT_MAX, "typed text must stay bounded");
    this.typed.push(text);
    if (this.typed.length > TYPED_KEPT_MAX) this.typed.shift();
    assert(this.typed.length >= 1, "typed text is kept");
  }

  quoteProblem(quote: string, claim: string): string | null {
    assert(this.seen.length <= SEEN_KEPT_MAX, "remembered pages must stay bounded");
    return quoteProblem(quote, this.seen, claim, this.typed);
  }

  get signedIn(): boolean {
    assert(this.options.login !== null, "only a watched login is known");
    return this.options.login.signedIn;
  }

  private record(step: ScenarioStep): void {
    assert(step.action.length > 0, "a recorded step needs an action");
    if (this.steps.length < SCENARIO_STEPS_MAX) this.steps.push(step);
    assert(this.steps.length <= SCENARIO_STEPS_MAX, "recorded steps must stay bounded");
  }

  private async act(
    name: string,
    action: BrowserActionName,
    input: Record<string, unknown>,
  ): Promise<ToolOutput> {
    this.options.signal.throwIfAborted();
    this.stepSeq += 1;
    const verb = name === "history" ? String(input["direction"]) : action;
    const { find: needle, ...args } = input;
    this.lastCommand = null;
    await this.options.login?.beforeStep();
    const outcome = await this.options.browser.execute(verb, args, this.stepSeq);
    await this.options.login?.afterStep({
      typedSecret: outcome.secret && outcome.ok,
      opensPage: name === "navigate" || name === "history",
    });
    const screenshot = outcome.screenshot === null
      ? null
      : `${this.options.jobDir}/${outcome.screenshot}`;
    if (screenshot !== null) this.screenshots.push(screenshot);
    if (outcome.ok && action !== "snapshot") {
      const { ref: usedRef, ...rest } = args;
      const stepArgs = outcome.target === null ? args : { ...rest, ...outcome.target };
      assert(usedRef === undefined || typeof usedRef === "string", "step ref must be text");
      this.record({
        driver: "browser", action: verb, args: stepArgs as ScenarioStep["args"], evidence: [],
      });
    }
    const label = outcome.target?.targetLabel ?? "";
    const isSecret = outcome.secret;
    if (isSecret && outcome.ok) this.typedSecret = true;
    if (!isSecret) for (const text of [args["text"], args["fileContent"]]) this.keepTyped(text);
    this.options.onStep({
      action: name, args: isSecret && "text" in args ? { ...args, text: "***" } : args,
      ok: outcome.ok,
      summary: isSecret ? `${name} on ${label || "a password field"}` : outcome.summary,
      error: isSecret && outcome.error !== null ? `${name} failed` : outcome.error,
      durationMs: outcome.durationMs, screenshot, url: outcome.snapshot?.url ?? null,
    });
    const signals = outcome.signals.map((signal) => `- ${signal}`).join("\n");
    const page = outcome.snapshot === null
      ? null : renderPage(outcome.snapshot, typeof needle === "string" ? needle : null);
    if (outcome.snapshot !== null) this.remember(outcome.snapshot);
    const text = [
      outcome.ok ? `Done: ${outcome.summary}` : `Failed: ${outcome.error}`,
      signals.length === 0 ? "" : `SIGNALS\n${signals}`,
      page ?? "The page could not be read.",
    ].filter((part) => part.length > 0).join("\n\n");
    return { text, screenshot: this.readScreenshot(screenshot) };
  }

  private readScreenshot(path: string | null): Uint8Array | null {
    if (path === null) return null;
    const file = join(this.options.artifactsDir, path);
    assert(file.startsWith(this.options.artifactsDir), "screenshot must stay in artifacts");
    return existsSync(file) ? new Uint8Array(readFileSync(file)) : null;
  }

  private shellTool(): AgentTool {
    const places = this.options.services.join(", ") || "the default service";
    return {
      description: "Run a shell command in the application's environment, as its user would in a " +
        "terminal. Returns the exit code, stdout and stderr.",
      schema: z.object({
        command: z.string().min(1).max(2_000),
        service: z.string().max(64).optional().describe(`Where to run it: ${places}`),
      }),
      run: async (input: { command: string; service?: string }) => {
        this.shellCalls += 1;
        if (this.shellCalls > SHELL_CALLS_MAX) throw new Error("shell call limit reached");
        this.shell ??= this.options.shell?.() ?? null;
        assert(this.shell !== null, "shell tool needs a shell driver");
        const result = await this.shell.execute(
          "exec", { ...input }, this.shellCalls, this.options.signal,
        );
        const { exitCode, stdout, stderr } = result;
        const ok = exitCode === 0;
        this.lastCommand = {
          command: input.command, service: input.service ?? null, exitCode, stdout,
        };
        this.keep(plainWords(`${stdout}\n${stderr}`));
        this.keepTyped(input.command);
        const ran = exitCode !== -1 && !result.timedOut;
        this.record({ driver: "shell", action: "exec", args: { ...input }, evidence: [], ok: ran });
        this.options.onStep({
          action: "run_command", args: { ...input }, ok, summary: `exit ${exitCode}`,
          error: result.error, durationMs: result.durationMs, screenshot: null, url: null,
        });
        const error = result.error === null ? "" : `\nERROR ${result.error}`;
        const cut = result.truncated ? "\n(output cut here)" : "";
        return { text: `EXIT ${exitCode}${error}\nSTDOUT\n${stdout}\nSTDERR\n${stderr}${cut}` };
      },
    };
  }

  async close(): Promise<void> {
    await this.shell?.close();
    this.shell = null;
    assert(this.shell === null, "closed toolbox must drop its shell");
  }
}

export function sourceTools(source: SourceContext): Record<string, AgentTool> {
  assert(source.repoRoot.length > 0, "source tools need a repository");
  const tools: Record<string, AgentTool> = {
    search_source: {
      description: "Search the repository with an extended regular expression, ignoring case.",
      schema: z.object({
        pattern: z.string().min(1).max(200),
        path: z.string().max(400).optional().describe("Folder or file to search in"),
      }),
      run: async (input: { pattern: string; path?: string }) =>
        ({ text: await searchSource(source, input.pattern, input.path ?? null) }),
    },
    read_source: {
      description: "Read up to 400 lines of a repository file.",
      schema: z.object({
        path: z.string().min(1).max(400),
        startLine: z.number().int().min(1).max(100_000).optional(),
      }),
      run: async (input: { path: string; startLine?: number }) => {
        const slice = readSourceFile(source, input.path, input.startLine ?? 1);
        const range = `lines ${slice.startLine} to ${slice.endLine} of ${slice.lineCount}`;
        return { text: `${slice.path}, ${range}\n${slice.content}` };
      },
    },
  };
  assert(Object.keys(tools).length === 2, "source has two tools");
  return tools;
}
