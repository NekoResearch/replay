import { assert } from "../manifest.ts";

export interface TokenPricing {
  readonly inputPerToken: number;
  readonly outputPerToken: number;
  readonly cachedInputPerToken: number | null;
}

export interface UsageTotals {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly costUsd: number | null;
  readonly estimated: boolean;
  readonly steps: number;
}

export interface ModelStepUsage {
  readonly inputTokens: number | undefined;
  readonly cachedInputTokens?: number | undefined;
  readonly outputTokens: number | undefined;
  readonly providerMetadata: unknown;
  readonly raw: unknown;
}

const NODES_VISITED_MAX = 200;
const KEYS_PER_NODE_MAX = 40;

function findCostField(root: unknown, field: string): number | null {
  assert(field.length > 0, "cost lookup needs a field name");
  const queue: unknown[] = [root];
  for (let index = 0; index < queue.length && index < NODES_VISITED_MAX; index += 1) {
    const node = queue[index];
    if (typeof node !== "object" || node === null || Array.isArray(node)) continue;
    const record = node as Record<string, unknown>;
    const value = record[field];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
    queue.push(...Object.values(record).slice(0, KEYS_PER_NODE_MAX));
  }
  assert(queue.length <= NODES_VISITED_MAX * KEYS_PER_NODE_MAX + 1, "cost lookup stays bounded");
  return null;
}

export function findReportedCost(providerMetadata: unknown, rawUsage: unknown): number | null {
  const cost = findCostField(providerMetadata, "list_cost") ??
    findCostField(rawUsage, "list_cost") ??
    findCostField(providerMetadata, "cost") ??
    findCostField(rawUsage, "cost");
  assert(cost === null || cost >= 0, "reported cost must be non-negative");
  assert(cost === null || Number.isFinite(cost), "reported cost must be finite");
  return cost;
}

export class UsageMeter {
  private input = 0;
  private output = 0;
  private cost = 0;
  private priced = true;
  private estimated = false;
  private steps = 0;

  constructor(
    private readonly pricing: TokenPricing | null,
    private readonly limits: { readonly tokens: number; readonly costUsd: number },
    initial: UsageTotals | null = null,
  ) {
    assert(limits.tokens > 0, "token limit must be positive");
    assert(limits.costUsd > 0, "cost limit must be positive");
    if (initial === null) return;
    this.input = initial.inputTokens;
    this.output = initial.outputTokens;
    this.cost = initial.costUsd ?? 0;
    this.priced = initial.costUsd !== null;
    this.estimated = initial.estimated;
    this.steps = initial.steps;
  }

  add(step: ModelStepUsage): UsageTotals {
    const input = Math.max(0, Math.round(step.inputTokens ?? 0));
    const output = Math.max(0, Math.round(step.outputTokens ?? 0));
    this.input += input;
    this.output += output;
    this.steps += 1;
    const reported = findReportedCost(step.providerMetadata, step.raw);
    if (reported !== null) {
      this.cost += reported;
    } else if (this.pricing !== null) {
      const { inputPerToken, outputPerToken, cachedInputPerToken } = this.pricing;
      const cached = Math.min(input, Math.max(0, Math.round(step.cachedInputTokens ?? 0)));
      this.cost += (input - cached) * inputPerToken + output * outputPerToken +
        cached * (cachedInputPerToken ?? inputPerToken);
      this.estimated = true;
    } else {
      this.priced = false;
    }
    assert(this.cost >= 0, "usage cost must be non-negative");
    assert(this.steps > 0, "usage steps must be counted");
    return this.totals();
  }

  totals(): UsageTotals {
    assert(Number.isFinite(this.cost), "usage cost must be finite");
    return {
      inputTokens: this.input,
      outputTokens: this.output,
      totalTokens: this.input + this.output,
      costUsd: this.priced ? Math.round(this.cost * 1_000_000) / 1_000_000 : null,
      estimated: this.estimated,
      steps: this.steps,
    };
  }

  exhausted(): boolean {
    assert(this.limits.tokens > 0, "token limit must be positive");
    return this.input + this.output >= this.limits.tokens || this.cost >= this.limits.costUsd;
  }
}
