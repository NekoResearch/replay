import { assert } from "../manifest.ts";
import type { BrowserDetectors } from "./oracle.ts";
import type {
  BrowserCapability,
  BrowserObservation,
  BrowserToolArtifacts,
  DriverDescriptor,
  DriverLifecycleState,
} from "./contracts.ts";
import type { BrowserSnapshot } from "../server/types.ts";
import type { DeadlineView } from "../core/time-budget.ts";

export class BrowserBusyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BrowserBusyError";
  }
}

const MAX_BROWSER_WAITERS = 16;
const BROWSER_WAIT_TIMEOUT_MS = 45_000;

function waitBounded(promise: Promise<void>, timeoutMs: number): Promise<void> {
  assert(timeoutMs > 0, "browser wait timeout must be positive");
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<void>((_, reject) => {
    timer = setTimeout(() => {
      reject(new BrowserBusyError("timed out waiting for the browser command slot"));
    }, timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== null) {
      clearTimeout(timer);
    }
  });
}

export class SerializedBrowser implements BrowserCapability {
  readonly descriptor: DriverDescriptor;
  private readonly inner: BrowserCapability;
  private tail: Promise<void> = Promise.resolve();
  private pending = 0;

  constructor(inner: BrowserCapability) {
    assert(inner.descriptor.kind === "browser", "serialized browser needs a browser driver");
    assert(inner.lifecycleState() === "created", "serialized browser must start before launch");
    this.inner = inner;
    this.descriptor = inner.descriptor;
  }

  get pendingCount(): number {
    assert(this.pending >= 0 && this.pending <= MAX_BROWSER_WAITERS, "pending count bounded");
    return this.pending;
  }

  private async run<T>(operation: () => Promise<T>): Promise<T> {
    if (this.pending >= MAX_BROWSER_WAITERS) {
      throw new BrowserBusyError("browser command queue is full");
    }
    this.pending += 1;
    const previous = this.tail;
    let release: () => void = () => undefined;
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await waitBounded(previous, BROWSER_WAIT_TIMEOUT_MS);
    } catch (error) {
      void previous.finally(() => {
        release();
        this.pending -= 1;
      });
      throw error;
    }
    try {
      return await operation();
    } finally {
      release();
      this.pending -= 1;
    }
  }

  launch(deadline?: DeadlineView): Promise<BrowserSnapshot> {
    return this.run(() => this.inner.launch(deadline));
  }

  execute(
    name: string,
    args: Record<string, unknown>,
    stepSeq: number,
    deadline?: DeadlineView,
  ): Promise<BrowserObservation> {
    return this.run(() => this.inner.execute(name, args, stepSeq, deadline));
  }

  close(): Promise<BrowserToolArtifacts> {
    return this.run(() => this.inner.close());
  }

  async cancel(): Promise<void> {
    assert(this.inner.cancel !== undefined || this.inner.lifecycleState() === "created",
      "serialized browser cannot cancel inner driver");
    if (this.inner.cancel !== undefined) {
      await this.inner.cancel();
    }
  }

  blockedCount(): number {
    return this.inner.blockedCount();
  }

  errorCount(): number {
    return this.inner.errorCount();
  }

  detectors(): BrowserDetectors {
    return this.inner.detectors();
  }

  lifecycleState(): DriverLifecycleState {
    return this.inner.lifecycleState();
  }
}
