import { assert } from "../manifest.ts";

export interface AgentControl {
  waitIfPaused(signal: AbortSignal): Promise<void>;
}

interface PauseWaiter {
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
  readonly signal: AbortSignal;
  readonly onAbort: () => void;
}

const PAUSE_WAITERS_MAX = 64;

export class PauseGate implements AgentControl {
  private pausedState = false;
  private readonly waiters: PauseWaiter[] = [];

  get paused(): boolean {
    assert(this.waiters.length <= PAUSE_WAITERS_MAX, "pause waiters must stay bounded");
    return this.pausedState;
  }

  get waiterCount(): number {
    return this.waiters.length;
  }

  pause(): boolean {
    if (this.pausedState) {
      return false;
    }
    this.pausedState = true;
    assert(this.paused, "pause gate must report paused");
    return true;
  }

  private release(waiter: PauseWaiter): void {
    const index = this.waiters.indexOf(waiter);
    if (index !== -1) {
      this.waiters.splice(index, 1);
    }
    waiter.signal.removeEventListener("abort", waiter.onAbort);
  }

  resume(): boolean {
    if (!this.pausedState) {
      return false;
    }
    this.pausedState = false;
    const pending = this.waiters.splice(0, this.waiters.length);
    for (const waiter of pending) {
      waiter.signal.removeEventListener("abort", waiter.onAbort);
      waiter.resolve();
    }
    assert(this.waiters.length === 0, "resume must release all pause waiters");
    return true;
  }

  async waitIfPaused(signal: AbortSignal): Promise<void> {
    if (!this.pausedState) {
      return;
    }
    if (signal.aborted) {
      throw new Error("session stopped");
    }
    if (this.waiters.length >= PAUSE_WAITERS_MAX) {
      throw new Error("pause waiter queue is full");
    }
    await new Promise<void>((resolve, reject) => {
      let waiter: PauseWaiter;
      const onAbort = (): void => {
        this.release(waiter);
        waiter.reject(new Error("session stopped"));
      };
      waiter = { resolve, reject, signal, onAbort };
      signal.addEventListener("abort", onAbort, { once: true });
      this.waiters.push(waiter);
      assert(this.waiters.length <= PAUSE_WAITERS_MAX, "pause waiter queue must stay bounded");
    });
  }
}
