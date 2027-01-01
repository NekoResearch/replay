import { assert } from "../manifest.ts";
import type { RoleName } from "./roles.ts";

export const JOBS_MAX = 400;

export interface JobWork {
  readonly id: string;
  readonly role: RoleName;
  readonly state: "finished" | "failed";
  readonly startedAt: number;
  readonly durationMs: number;
  readonly modelMs: number;
  readonly toolMs: number;
  readonly turns: number;
  readonly steps: number;
}

export class JobMeter {
  private modelMs = 0;
  private toolMs = 0;
  private turns = 0;
  private steps = 0;

  constructor(
    private readonly id: string,
    private readonly role: RoleName,
    private readonly startedAt: number,
  ) {
    assert(id.length > 0, "a metered job needs an id");
    assert(startedAt > 0, "a metered job needs a start time");
  }

  addTurn(modelMs: number): void {
    assert(modelMs >= 0, "model time must be non-negative");
    this.modelMs += modelMs;
    this.turns += 1;
    assert(Number.isFinite(this.modelMs), "model time must be finite");
  }

  addStep(toolMs: number): void {
    assert(toolMs >= 0, "tool time must be non-negative");
    this.toolMs += toolMs;
    this.steps += 1;
    assert(Number.isFinite(this.toolMs), "tool time must be finite");
  }

  end(state: JobWork["state"], endedAt: number): JobWork {
    const durationMs = Math.max(0, endedAt - this.startedAt);
    assert(Number.isSafeInteger(this.turns), "turns must be a count");
    assert(Number.isSafeInteger(this.steps), "steps must be a count");
    return {
      id: this.id, role: this.role, state, startedAt: this.startedAt, durationMs,
      modelMs: Math.round(this.modelMs), toolMs: Math.round(this.toolMs),
      turns: this.turns, steps: this.steps,
    };
  }
}
