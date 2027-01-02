import { renameSync, writeFileSync } from "node:fs";
import type { BrowserContext, ConsoleMessage, Page, Request } from "playwright-core";
import { assert } from "../manifest.ts";
import { withoutSecretFields } from "./secret-fields.ts";

export interface NetworkEntry {
  readonly atMs: number;
  readonly durationMs: number;
  readonly method: string;
  readonly url: string;
  readonly type: string;
  readonly status: number | null;
  readonly failure: string | null;
  readonly requestBody: string | null;
  readonly responseBody: string | null;
}

type KeptEntry = Omit<NetworkEntry, "responseBody"> & { responseBody: string | null };

export interface ConsoleEntry {
  readonly atMs: number;
  readonly level: string;
  readonly text: string;
  readonly source: string | null;
}

export interface Timeline {
  readonly startedAtMs: number;
  readonly endedAtMs: number;
  readonly network: readonly NetworkEntry[];
  readonly console: readonly ConsoleEntry[];
}

const ENTRIES_MAX = 300;
const PENDING_MAX = 500;
const URL_CHARS_MAX = 800;
const TEXT_CHARS_MAX = 2_000;
const BODY_CHARS_MAX = 4_000;
const BODY_CHARS_READ = 16_000;
const BODY_BYTES_MAX = 256 * 1024;
const PACKED_BYTES_MAX = 64 * 1024;
const READING_MAX = 20;
const BODY_WAIT_MS = 2_000;
const UNANSWERED = "no answer before the recording ended";
const DATA_TYPES: ReadonlySet<string> = new Set(["document", "fetch", "xhr"]);
const TEXT_BODY = /json|text\/|xml|x-www-form-urlencoded|graphql/i;

export class BrowserTimeline {
  private readonly network: KeptEntry[] = [];
  private readonly console: ConsoleEntry[] = [];
  private readonly starts = new Map<Request, number>();
  private readonly opened = new WeakMap<Page, number>();
  private readonly reading = new Set<Promise<void>>();

  constructor(
    context: BrowserContext,
    private readonly startedAtMs: number,
    private readonly hide: (text: string) => string,
  ) {
    assert(startedAtMs > 0, "a timeline needs a start");
    assert(typeof hide === "function", "a timeline hides secrets");
    context.on("page", (page) => this.opened.set(page, Date.now()));
    context.on("request", (request) => this.begin(request));
    context.on("requestfinished", (request) => this.end(request));
    context.on("requestfailed", (request) => this.end(request));
    context.on("console", (message) => this.say(message));
    context.on("weberror", (error) => this.keep(this.console, {
      atMs: Date.now(), level: "exception", source: null,
      text: (error.error().stack ?? error.error().message).slice(0, BODY_CHARS_READ),
    }));
  }

  private keep<T>(list: T[], entry: T): void {
    assert(list.length <= ENTRIES_MAX, "a timeline must stay bounded");
    list.push(entry);
    if (list.length > ENTRIES_MAX) list.shift();
    assert(list.length > 0, "the newest entry is kept");
  }

  private say(message: ConsoleMessage): void {
    const { url, lineNumber } = message.location();
    assert(ENTRIES_MAX > 0, "a timeline keeps entries");
    this.keep(this.console, {
      atMs: Date.now(), level: message.type(), text: message.text().slice(0, BODY_CHARS_READ),
      source: url.length === 0 ? null : `${url}:${lineNumber + 1}`,
    });
    assert(this.console.length > 0, "a console line is kept");
  }

  private begin(request: Request): void {
    this.starts.set(request, Date.now());
    const oldest = this.starts.keys().next().value;
    if (this.starts.size > PENDING_MAX && oldest !== undefined) this.starts.delete(oldest);
    assert(this.starts.size <= PENDING_MAX, "waiting requests must stay bounded");
    assert(PENDING_MAX >= ENTRIES_MAX, "a kept request had room to wait");
  }

  private end(request: Request): void {
    const atMs = this.starts.get(request);
    this.starts.delete(request);
    if (atMs === undefined || !/^https?:/.test(request.url())) return;
    const endedAtMs = Date.now();
    assert(atMs > 0, "a request has a start");
    const work = this.read(request, atMs, endedAtMs).catch(() => undefined);
    this.reading.add(work);
    void work.finally(() => this.reading.delete(work));
    assert(this.reading.size > 0, "a finished request is being read");
  }

  private async read(request: Request, atMs: number, endedAtMs: number): Promise<void> {
    const response = request.failure() === null ? await request.response() : null;
    const status = response?.status() ?? null;
    const isData = DATA_TYPES.has(request.resourceType());
    if (!isData && status !== null && status < 400) return;
    const type = response?.headers()["content-type"] ?? "";
    const entry = this.entryOf(request, atMs, endedAtMs, status, null);
    this.keep(this.network, entry);
    const isRead = request.resourceType() !== "document" && TEXT_BODY.test(type) &&
      this.reading.size <= READING_MAX;
    if (response === null || !isRead) return;
    const bytesMax = "content-encoding" in response.headers() ? PACKED_BYTES_MAX : BODY_BYTES_MAX;
    if ((await request.sizes()).responseBodySize > bytesMax) return;
    entry.responseBody = this.shorten(await response.text());
    assert(endedAtMs > 0, "only an ended request has a body");
  }

  private entryOf(
    request: Request, atMs: number, endedAtMs: number, status: number | null,
    failure: string | null,
  ): KeptEntry {
    assert(atMs > 0 && endedAtMs > 0, "a request has a start and an end");
    assert(request.method().length > 0, "a request has a method");
    return {
      atMs, durationMs: Math.max(0, endedAtMs - atMs), method: request.method(),
      url: request.url(), type: request.resourceType(), status,
      failure: failure ?? request.failure()?.errorText ?? null,
      requestBody: this.shorten(request.postData()), responseBody: null,
    };
  }

  private unanswered(nowMs: number): KeptEntry[] {
    assert(this.starts.size <= PENDING_MAX, "waiting requests must stay bounded");
    const waiting = [...this.starts].filter(([request]) =>
      /^https?:/.test(request.url()) && DATA_TYPES.has(request.resourceType()));
    assert(waiting.length <= this.starts.size, "only waiting requests are unanswered");
    return waiting.map(([request, atMs]) =>
      this.entryOf(request, atMs, nowMs, null, UNANSWERED));
  }

  private shorten(body: string | null): string | null {
    assert(BODY_CHARS_READ >= BODY_CHARS_MAX, "enough of a body is read to show");
    if (body === null || body.length > BODY_BYTES_MAX) return null;
    const shown = withoutSecretFields(this.hide(body)).slice(0, BODY_CHARS_READ);
    assert(shown.length <= BODY_CHARS_READ, "a body in memory must stay bounded");
    return shown;
  }

  private clean(text: string, charsMax: number): string {
    assert(charsMax > 0, "kept text needs a limit");
    const shown = withoutSecretFields(this.hide(text)).slice(0, charsMax);
    assert(shown.length <= charsMax, "kept text must stay bounded");
    return shown;
  }

  async save(path: string, page: Page | null): Promise<void> {
    await Promise.race([
      Promise.allSettled([...this.reading]),
      new Promise((done) => setTimeout(done, BODY_WAIT_MS)),
    ]);
    const body = (text: string | null): string | null =>
      text === null ? null : this.clean(text, BODY_CHARS_MAX);
    const endedAtMs = Date.now();
    const network = [...this.network, ...this.unanswered(endedAtMs)]
      .toSorted((left, right) => left.atMs - right.atMs).slice(-ENTRIES_MAX);
    const startedAtMs = (page === null ? null : this.opened.get(page)) ?? this.startedAtMs;
    const timeline: Timeline = {
      startedAtMs, endedAtMs,
      network: network.map((entry) => ({
        ...entry, url: this.clean(entry.url, URL_CHARS_MAX),
        requestBody: body(entry.requestBody), responseBody: body(entry.responseBody),
      })),
      console: this.console.map((entry) => ({
        ...entry, text: this.clean(entry.text, TEXT_CHARS_MAX),
        source: entry.source === null ? null : this.clean(entry.source, URL_CHARS_MAX),
      })),
    };
    assert(timeline.network.length <= ENTRIES_MAX, "saved requests must stay bounded");
    assert(timeline.console.length <= ENTRIES_MAX, "saved console lines must stay bounded");
    writeFileSync(`${path}.partial`, JSON.stringify(timeline), { mode: 0o600 });
    renameSync(`${path}.partial`, path);
  }
}
