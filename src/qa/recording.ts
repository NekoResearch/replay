import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assert, isRecord } from "../manifest.ts";
import type { Timeline } from "../server/browser-timeline.ts";
import { withoutSecretFields } from "../server/secret-fields.ts";

export interface RecordedStep {
  readonly atMs: number;
  readonly durationMs: number;
  readonly action: string;
  readonly summary: string;
  readonly ok: boolean;
  readonly error: string | null;
  readonly url: string | null;
}

export interface Recording {
  readonly video: string | null;
  readonly trace: string | null;
  readonly timeline: string;
}

const STEPS_MAX = 200;
const TEXT_CHARS_MAX = 800;
const FILE = "recording.json";

const textOf = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 ? value.slice(0, TEXT_CHARS_MAX) : null;

export class Recorder {
  private steps: RecordedStep[] = [];
  private files: { video: string | null; trace: string | null; timeline: string } | null = null;

  constructor(private readonly artifactsDir: string) {
    assert(artifactsDir.length > 0, "a recording needs a directory");
    assert(FILE.endsWith(".json"), "a recording is described in JSON");
  }

  onEvent(type: string, data: Record<string, unknown>): void {
    assert(type.length > 0, "an event needs a type");
    if (type === "job" && data["state"] === "started") this.steps = [];
    if (type === "recording") {
      const timeline = textOf(data["timeline"]);
      this.files = timeline === null ? null
        : { video: textOf(data["video"]), trace: textOf(data["trace"]), timeline };
    }
    if (type !== "step" || this.steps.length >= STEPS_MAX) return;
    const durationMs = Number(data["durationMs"]);
    assert(durationMs >= 0, "a step has a length");
    this.steps.push({
      atMs: Date.now() - durationMs, durationMs, action: textOf(data["action"]) ?? "step",
      summary: textOf(data["summary"]) ?? "", ok: data["ok"] === true,
      error: textOf(data["error"]), url: textOf(data["url"]),
    });
  }

  save(hide: (text: string) => string): Recording | null {
    if (this.files === null) return null;
    const { video, trace, timeline } = this.files;
    const read: unknown = JSON.parse(readFileSync(join(this.artifactsDir, timeline), "utf8"));
    assert(isRecord(read), "a timeline is an object");
    const { startedAtMs, endedAtMs, network, console } = read as unknown as Timeline;
    const from = (atMs: number): number => Math.max(0, atMs - startedAtMs);
    const clean = (text: string): string => withoutSecretFields(hide(text));
    const document = {
      version: 1, startedAtMs, durationMs: from(endedAtMs),
      steps: this.steps.map((step) => ({
        ...step, atMs: from(step.atMs), summary: clean(step.summary),
        error: step.error === null ? null : clean(step.error),
        url: step.url === null ? null : clean(step.url),
      })),
      network: network.map((entry) => ({ ...entry, atMs: from(entry.atMs) })),
      console: console.map((entry) => ({ ...entry, atMs: from(entry.atMs) })),
    };
    writeFileSync(join(this.artifactsDir, FILE), JSON.stringify(document), { mode: 0o600 });
    assert(document.steps.length <= STEPS_MAX, "recorded steps must stay bounded");
    return { video, trace, timeline: FILE };
  }
}
