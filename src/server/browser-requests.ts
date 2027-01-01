import { assert } from "../manifest.ts";

export const BACKGROUND_AFTER_MS = 10_000;
export const SCRIPT_WAIT_MS = 2_000;
export const STUCK_AFTER_MS = 4_000;
export const OPEN_REQUESTS_MAX = 2_000;

export type RequestKind = "data" | "script" | "stream";

interface OpenRequest {
  readonly kind: RequestKind;
  readonly page: object;
  readonly url: string;
  readonly startedAtMs: number;
  readonly isPageLoad: boolean;
  readonly isReported: boolean;
}

export interface Unfinished {
  readonly requests: number;
  readonly streams: number;
}

export class OpenRequests {
  private readonly open = new Map<object, OpenRequest>();
  private isPageLoad = true;
  private actionAtMs: number;
  private changedAtMs: number;

  constructor(private readonly now: () => number) {
    assert(SCRIPT_WAIT_MS < BACKGROUND_AFTER_MS, "a script is given up before a request");
    assert(STUCK_AFTER_MS < BACKGROUND_AFTER_MS, "a request is reported before it is ignored");
    this.actionAtMs = now();
    this.changedAtMs = this.actionAtMs;
    assert(Number.isFinite(this.actionAtMs), "open requests need a working clock");
  }

  get size(): number {
    assert(this.open.size <= OPEN_REQUESTS_MAX, "open requests must stay bounded");
    return this.open.size;
  }

  beginAction(): void {
    const nowMs = this.now();
    assert(nowMs >= this.actionAtMs, "the request clock must not go backwards");
    this.actionAtMs = nowMs;
    this.changedAtMs = nowMs;
    this.isPageLoad = false;
    for (const [key, request] of this.open) {
      if (!this.isAwaited(request, nowMs)) this.open.delete(key);
    }
    assert(this.size <= OPEN_REQUESTS_MAX, "open requests must stay bounded");
  }

  beginPageLoad(): void {
    assert(this.now() >= this.actionAtMs, "a page loads during an action");
    this.isPageLoad = true;
  }

  add(key: object, kind: "data" | "script", page: object, url: string): void {
    assert(!this.open.has(key), "a request starts once");
    if (this.open.size === OPEN_REQUESTS_MAX) {
      const oldest = this.open.keys().next();
      if (oldest.done === false) this.open.delete(oldest.value);
    }
    this.changedAtMs = this.now();
    this.open.set(key, {
      kind, page, url, startedAtMs: this.changedAtMs, isPageLoad: this.isPageLoad,
      isReported: false,
    });
    assert(this.size <= OPEN_REQUESTS_MAX, "open requests must stay bounded");
  }

  becomeStream(key: object): void {
    const request = this.open.get(key);
    if (request === undefined || request.kind === "script") return;
    if (request.isPageLoad) this.remove(key);
    else this.open.set(key, { ...request, kind: "stream" });
    assert(this.size <= OPEN_REQUESTS_MAX, "open requests must stay bounded");
  }

  remove(key: object): void {
    if (this.open.delete(key)) this.changedAtMs = this.now();
    assert(!this.open.has(key), "a finished request must not stay open");
  }

  removePage(page: object): void {
    for (const [key, request] of this.open) {
      if (request.page === page) this.remove(key);
    }
    assert(this.size <= OPEN_REQUESTS_MAX, "open requests must stay bounded");
  }

  removeScript(url: string): void {
    assert(typeof url === "string", "a script is known by its URL");
    for (const [key, request] of this.open) {
      if (request.kind === "script" && request.url === url) this.remove(key);
    }
    assert(this.size <= OPEN_REQUESTS_MAX, "open requests must stay bounded");
  }

  quietForMs(): number {
    const nowMs = this.now();
    assert(nowMs >= this.changedAtMs, "the request clock must not go backwards");
    for (const request of this.open.values()) {
      if (this.isAwaited(request, nowMs)) return 0;
    }
    return nowMs - this.changedAtMs;
  }

  takeUnfinished(): Unfinished {
    const nowMs = this.now();
    let requests = 0;
    let streams = 0;
    for (const [key, request] of this.open) {
      if (request.kind === "script" || !this.isAwaited(request, nowMs)) continue;
      if (request.kind === "stream") streams += 1;
      else if (!request.isReported && nowMs - request.startedAtMs >= STUCK_AFTER_MS) {
        requests += 1;
        this.open.set(key, { ...request, isReported: true });
      }
    }
    assert(requests + streams <= this.size, "unfinished requests are open requests");
    return { requests, streams };
  }

  private isAwaited(request: OpenRequest, nowMs: number): boolean {
    const ageMs = nowMs - request.startedAtMs;
    assert(ageMs >= 0, "a request cannot start in the future");
    if (request.kind === "script") return ageMs < SCRIPT_WAIT_MS;
    return request.startedAtMs >= this.actionAtMs || ageMs < BACKGROUND_AFTER_MS;
  }
}
