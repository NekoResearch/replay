import type { Page, Request, Response } from "playwright-core";
import { assert } from "../manifest.ts";
import type { BrowserDetectors } from "../verifier/oracle.ts";
import { OpenRequests } from "./browser-requests.ts";

export type BrowserLogChannel =
  | "console" | "network" | "pageerror" | "blocked" | "fault" | "dialog";

export interface BrowserLogEntry {
  readonly channel: BrowserLogChannel;
  readonly data: Record<string, unknown>;
}

type SignalKind = "console" | "page" | "http4xx" | "http5xx" | "request" | "stuck";

interface Signal {
  readonly kind: SignalKind;
  readonly detail: string;
}

const SIGNALS_MAX = 200;
const FRESH_SIGNALS_MAX = 12;
const FRESH_NOTES_MAX = 4;
const LOGS_MAX = 2_000;
const DETAIL_CHARS_MAX = 400;
const DATA_REQUEST_TYPES: ReadonlySet<string> = new Set(["fetch", "xhr", "document"]);
const WORKERS_MAX = 50;
const STREAM_TYPE = "text/event-stream";
const RESOURCE_ERROR_PATTERN = /^Failed to load resource: /;

export function isFrom(url: string, origin: string): boolean {
  assert(origin.startsWith("http"), "an address is compared with an HTTP origin");
  assert(new URL(origin).origin === origin, "an origin has no path");
  return URL.canParse(url) && new URL(url).origin === origin;
}

function isPageLoad(request: Request): boolean {
  assert(request.url().length > 0, "a request has a URL");
  if (!request.isNavigationRequest()) return false;
  try {
    return request.frame().parentFrame() === null;
  } catch {
    return true;
  }
}

export class BrowserSignals {
  private readonly signals: Signal[] = [];
  private fresh: string[] = [];
  private freshNotes = 0;
  private logsLeft = LOGS_MAX;
  readonly requests = new OpenRequests(() => performance.now());
  private readonly workerUrls = new Set<string>();

  constructor(
    private readonly origin: string,
    private readonly onLog: (entry: BrowserLogEntry) => void,
    private readonly hide: (text: string) => string = (text) => text,
  ) {
    assert(origin.startsWith("http"), "browser signals need an HTTP origin");
    assert(typeof onLog === "function", "browser signals need a log sink");
  }

  cut(text: string, charsMax: number): string {
    assert(charsMax > 0, "cut text needs a limit");
    const shown = this.hide(text).slice(0, charsMax);
    assert(shown.length <= charsMax, "cut text must stay bounded");
    return shown;
  }

  attach(page: Page): void {
    assert(!page.isClosed(), "signals attach to an open page");
    page.on("console", (message) => {
      if (message.type() !== "error") return;
      const text = message.text();
      if (RESOURCE_ERROR_PATTERN.test(text)) return;
      this.record("console", `console error: ${text}`);
      this.log("console", { level: "error", text: this.cut(text, 800) });
    });
    page.on("pageerror", (error) => {
      this.record("page", `uncaught exception: ${error.message}`);
      this.log("pageerror", { message: this.cut(error.message, 800) });
    });
    page.on("request", (request) => this.track(request, page));
    page.on("requestfinished", (request) => this.requests.remove(request));
    page.on("requestfailed", (request) => this.requestFailed(request));
    page.on("response", (response) => this.responseReceived(response));
    page.on("close", () => this.requests.removePage(page));
  }

  log(channel: BrowserLogChannel, data: Record<string, unknown>): void {
    assert(channel.length > 0, "browser log needs a channel");
    if (this.logsLeft <= 0) return;
    this.logsLeft -= 1;
    this.onLog({ channel, data });
  }

  record(kind: SignalKind, detail: string): void {
    assert(detail.length > 0, "browser signal needs a detail");
    const bounded = this.cut(detail.replace(/\s+/g, " "), DETAIL_CHARS_MAX);
    if (this.signals.length >= SIGNALS_MAX) this.signals.shift();
    this.signals.push({ kind, detail: bounded });
    if (this.fresh.length < FRESH_SIGNALS_MAX && !this.fresh.includes(bounded)) {
      this.fresh.push(bounded);
    }
    assert(this.signals.length <= SIGNALS_MAX, "browser signals must stay bounded");
  }

  note(detail: string): void {
    assert(detail.length > 0, "browser note must not be empty");
    const bounded = this.cut(detail, DETAIL_CHARS_MAX);
    if (this.freshNotes >= FRESH_NOTES_MAX || this.fresh.includes(bounded)) return;
    if (this.fresh.length >= FRESH_SIGNALS_MAX) return;
    this.freshNotes += 1;
    this.fresh.push(bounded);
    assert(this.fresh.length <= FRESH_SIGNALS_MAX, "fresh signals must stay bounded");
  }

  takeFresh(): readonly string[] {
    const taken = this.fresh;
    this.fresh = [];
    this.freshNotes = 0;
    assert(taken.length <= FRESH_SIGNALS_MAX, "fresh signals must stay bounded");
    return taken;
  }

  ignoreWorker(url: string): void {
    assert(typeof url === "string", "a worker is known by its script URL");
    if (this.workerUrls.size === WORKERS_MAX) {
      const oldest = this.workerUrls.values().next();
      if (oldest.done === false) this.workerUrls.delete(oldest.value);
    }
    this.workerUrls.add(url);
    this.requests.removeScript(url);
    assert(this.workerUrls.size <= WORKERS_MAX, "known workers must stay bounded");
  }

  detectors(): BrowserDetectors {
    const of = (kind: SignalKind): string[] =>
      this.signals.filter((signal) => signal.kind === kind).map((signal) => signal.detail);
    assert(this.signals.length <= SIGNALS_MAX, "browser signals must stay bounded");
    return {
      consoleErrors: of("console"),
      pageErrors: of("page"),
      httpErrors: of("http5xx"),
      http4xxErrors: of("http4xx"),
      requestFailures: of("request"),
      stuckLoading: of("stuck"),
    };
  }

  private track(request: Request, page: Page): void {
    const type = request.resourceType();
    if (type !== "script" && !DATA_REQUEST_TYPES.has(type)) return;
    if (type === "script" && this.workerUrls.has(request.url())) return;
    if (isPageLoad(request)) this.requests.beginPageLoad();
    this.requests.add(request, type === "script" ? "script" : "data", page, request.url());
    assert(this.requests.size > 0, "a tracked request is open");
  }

  private requestFailed(request: Request): void {
    this.requests.remove(request);
    if (!DATA_REQUEST_TYPES.has(request.resourceType())) return;
    const failure = request.failure()?.errorText ?? "failed";
    if (/aborted|cancell?ed/i.test(failure)) return;
    const detail = `request failed: ${request.method()} ${request.url()} ${failure}`;
    if (isFrom(request.url(), this.origin)) this.record("request", detail);
    else this.note(detail);
    this.log("network", {
      event: "requestfailed",
      method: request.method(),
      url: this.cut(request.url(), 400),
      failure: this.cut(failure, 200),
    });
  }

  private responseReceived(response: Response): void {
    const status = response.status();
    assert(Number.isInteger(status), "response status must be an integer");
    if (response.headers()["content-type"]?.startsWith(STREAM_TYPE) === true) {
      this.requests.becomeStream(response.request());
    }
    if (status < 400) return;
    const request = response.request();
    if (!DATA_REQUEST_TYPES.has(request.resourceType())) return;
    const detail = `HTTP ${status}: ${request.method()} ${response.url()}`;
    this.record(status >= 500 ? "http5xx" : "http4xx", detail);
    this.log("network", {
      event: "response",
      method: request.method(),
      url: this.cut(response.url(), 400),
      status,
    });
  }
}
