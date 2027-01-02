import { chmodSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  BrowserContext, BrowserContextOptions, Dialog, Page, Request, Route,
} from "playwright-core";
import {
  assertBrowserSnapshot,
  SNAPSHOT_TEXT_CHARS_MAX,
  SNAPSHOT_TREE_CHARS_MAX,
  type BrowserSnapshot,
} from "../core/browser-snapshot.ts";
import { assert } from "../manifest.ts";
import {
  assertBrowserAction,
  assertBrowserEngine,
  BrowserLostError,
  createBrowserDescriptor,
  DriverLifecycle,
  type AuthObservation,
  type BrowserCapability,
  type BrowserEngine,
  type BrowserObservation,
  type BrowserToolArtifacts,
  type DriverDescriptor,
  type DriverLifecycleState,
  type RoleCredentials,
  type RoleLoginSpec,
} from "../verifier/contracts.ts";
import type { BrowserDetectors } from "../verifier/oracle.ts";
import type { FaultRule } from "../verifier/profile.ts";
import { performAction, type ActionHost } from "./browser-actions.ts";
import { EgressProxy, isLocalHost } from "./browser-egress.ts";
import { describeRef, resolveElement, type ElementTarget } from "./browser-elements.ts";
import { CURSOR_OVERLAY_SCRIPT } from "./browser-overlay.ts";
import { acquireBrowser } from "./browser-pool.ts";
import { unchangedForMs, watchPages } from "./browser-render.ts";
import { BrowserSignals, type BrowserLogEntry } from "./browser-signals.ts";
import { BrowserTimeline } from "./browser-timeline.ts";
import type { Hide } from "./secret-fields.ts";
import { watchSharedWorkers } from "./browser-workers.ts";
import { chromiumStatus } from "./chromium.ts";

export { closeSharedBrowsers } from "./browser-pool.ts";
export type { BrowserLogEntry } from "./browser-signals.ts";

export type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;

export interface BrowserOptions {
  readonly targetUrl: string;
  readonly artifactsDir: string;
  readonly recording: "full" | "fast";
  readonly keepsTimeline?: boolean;
  readonly engine?: BrowserEngine;
  readonly faults?: readonly FaultRule[];
  readonly refMode?: "snapshot" | "position";
  readonly storageState?: StorageState;
  readonly signal?: AbortSignal;
  readonly onLog?: (entry: BrowserLogEntry) => void;
  readonly onSecret?: (secret: string) => void;
  readonly hide?: Hide;
}

type SettleEnd = "settled" | "changing" | "loading";

const VIEWPORT = { width: 1280, height: 800 } as const;
const ACTION_TIMEOUT_MS = 10_000;
const NAVIGATION_TIMEOUT_MS = 20_000;
const SETTLE_TIMEOUT_MS = 5_000;
const SETTLE_QUIET_MS = 300;
const SETTLE_POLL_MS = 50;
const SETTLE_POLLS_MAX = Math.ceil(SETTLE_TIMEOUT_MS / SETTLE_POLL_MS);
const RENDER_TIMEOUT_MS = 2_000;
const RENDER_POLLS_MAX = Math.ceil(RENDER_TIMEOUT_MS / SETTLE_POLL_MS);
const SNAPSHOT_TIMEOUT_MS = 10_000;
const CLOSE_TIMEOUT_MS = 10_000;
const TABS_MAX = 6;
const ERROR_CHARS_MAX = 500;
const FAULTS_MAX = 16;
const RETURNS_MAX = 50;
const SECRET_LABEL_PATTERN = /passw|passcode|secret|token|api.?key/i;
const COOKIES_MAX = 200;
const STORAGE_CHARS_MAX = 1_000_000;

function errorText(error: unknown, secrets: readonly string[] = []): string {
  const message = error instanceof Error ? error.message : String(error);
  const raw = secrets.toSorted((left, right) => right.length - left.length)
    .reduce((text, secret) => text.split(secret).join("***"), message);
  const plain = raw.replace(/\u001b\[[0-9;]*m/g, "").trim().slice(0, ERROR_CHARS_MAX);
  assert(plain.length <= ERROR_CHARS_MAX, "browser error text must stay bounded");
  return plain.length > 0 ? plain : "unknown browser error";
}

function hasFrame(request: Request): boolean {
  assert(request.isNavigationRequest(), "only navigations have a frame to check");
  try {
    return request.frame() !== null;
  } catch {
    return false;
  }
}

function isInnerFrame(request: Request): boolean {
  assert(request.isNavigationRequest(), "only navigations have a frame to check");
  return hasFrame(request) && request.frame().parentFrame() !== null;
}

function parseTargetUrl(raw: string): URL {
  assert(raw.length > 0 && raw.length <= 2_000, "target URL must be bounded");
  const parsed = new URL(raw);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("target URL must use http or https");
  }
  assert(parsed.host.length > 0, "target URL needs a host");
  return parsed;
}

const NO_WEBRTC_SCRIPT =
  "delete globalThis.RTCPeerConnection; delete globalThis.webkitRTCPeerConnection;";

export function keepPrivate(path: string): boolean {
  assert(path.length > 0, "a file has a path");
  try {
    chmodSync(path, 0o600);
  } catch {
    return false;
  }
  assert(existsSync(path), "a private file still exists");
  return true;
}

export class BrowserDriver implements BrowserCapability, ActionHost {
  readonly descriptor: DriverDescriptor;
  readonly targetUrl: string;
  readonly origin: string;
  readonly refMode: "snapshot" | "position";
  readonly signals: BrowserSignals;
  private readonly options: BrowserOptions;
  private readonly engine: BrowserEngine;
  private readonly lifecycle = new DriverLifecycle();
  private readonly egress: EgressProxy;
  private readonly faultsLeft = new Map<string, number>();
  private readonly onAbort = (): void => void this.cancel();
  private context: BrowserContext | null = null;
  private current: Page | null = null;
  private videoDir: string | null = null;
  private timeline: BrowserTimeline | null = null;
  private lost: string | null = null;
  private returns = 0;
  private openingTab: Request | null = null;
  private closing: Promise<BrowserToolArtifacts> | null = null;
  private lastTree = "";
  private lastEnd: SettleEnd = "settled";
  private stopWorkerWatch: (() => Promise<void>) | null = null;
  private dialogReply: { readonly accept: boolean; readonly text: string | null } = {
    accept: true,
    text: null,
  };

  constructor(options: BrowserOptions) {
    const target = parseTargetUrl(options.targetUrl);
    const faults = options.faults ?? [];
    assert(options.artifactsDir.length > 0, "browser needs an artifacts directory");
    assert(faults.length <= FAULTS_MAX, "browser fault rules must stay bounded");
    this.options = options;
    this.targetUrl = target.toString();
    this.origin = target.origin;
    this.refMode = options.refMode ?? "snapshot";
    this.engine = assertBrowserEngine(options.engine ?? "chromium");
    this.signals = new BrowserSignals(this.origin, options.onLog ?? (() => {}), options.hide);
    this.egress = new EgressProxy(this.origin, (address) =>
      this.noteBlocked(address, "a connection went to a private or unknown host"));
    for (const rule of faults) {
      assert(!this.faultsLeft.has(rule.id), "browser fault rule ids must be unique");
      this.faultsLeft.set(rule.id, rule.count);
    }
    this.descriptor = createBrowserDescriptor(this.engine, chromiumStatus().version);
  }

  lifecycleState(): DriverLifecycleState {
    return this.lifecycle.current;
  }

  private untilAborted<T>(work: Promise<T>): Promise<T> {
    const { signal } = this.options;
    if (signal === undefined) return work;
    work.catch(() => undefined);
    return new Promise<T>((done, fail) => {
      const abort = (): void => fail(signal.reason);
      if (signal.aborted) return abort();
      signal.addEventListener("abort", abort, { once: true });
      work.then(done, fail).finally(() => signal.removeEventListener("abort", abort));
    });
  }

  launch(): Promise<BrowserSnapshot> {
    return this.untilAborted(this.open());
  }

  execute(
    name: string,
    args: Record<string, unknown>,
    stepSeq: number,
  ): Promise<BrowserObservation> {
    return this.untilAborted(this.perform(name, args, stepSeq));
  }

  private async open(): Promise<BrowserSnapshot> {
    assert(this.lifecycle.current === "created", "browser driver can launch only once");
    this.options.signal?.throwIfAborted();
    mkdirSync(join(this.options.artifactsDir, "steps"), { recursive: true });
    const browser = await acquireBrowser(this.engine);
    this.options.signal?.throwIfAborted();
    const server = await this.egress.start();
    this.context = await browser.newContext({ ...this.contextOptions(), proxy: { server } });
    if (this.options.signal?.aborted === true) await this.context.close();
    this.options.signal?.throwIfAborted();
    this.lifecycle.activate();
    this.options.signal?.addEventListener("abort", this.onAbort, { once: true });
    if (this.engine !== "chromium") {
      await this.context.addInitScript({ content: NO_WEBRTC_SCRIPT });
    }
    if (this.options.recording === "full") {
      await this.context.addInitScript({ content: CURSOR_OVERLAY_SCRIPT });
      await this.context.tracing.start({ screenshots: true, snapshots: true });
      const hide: Hide = this.options.hide ?? ((text) => text);
      if (this.options.keepsTimeline === true) {
        this.timeline = new BrowserTimeline(this.context, Date.now(), hide);
      }
    }
    await watchPages(this.context);
    if (this.engine === "chromium") {
      const stopWatch = await watchSharedWorkers(browser, (url) => this.signals.ignoreWorker(url));
      if (this.lifecycleState() === "active") this.stopWorkerWatch = stopWatch;
      else await stopWatch();
      this.options.signal?.throwIfAborted();
    }
    await this.installRoutes(this.context);
    this.context.on("page", (page) => this.adoptPage(page));
    this.context.on("request", (request) => {
      if (request.isNavigationRequest() && !hasFrame(request)) this.openingTab = request;
    });
    this.context.on("requestfailed", (request) => {
      if (request === this.openingTab) this.openingTab = null;
    });
    this.context.on("close", () => { this.lost ??= "the browser closed"; });
    const page = await this.context.newPage();
    await page.goto(this.targetUrl, {
      waitUntil: "domcontentloaded",
      timeout: NAVIGATION_TIMEOUT_MS,
    });
    await this.settle();
    const snapshot = await this.snapshot();
    await this.screenshot(0);
    assert(this.current !== null, "launched browser must have a page");
    return snapshot;
  }

  private contextOptions(): BrowserContextOptions {
    const storage = this.options.storageState;
    const base = {
      viewport: VIEWPORT,
      acceptDownloads: true,
      ...(storage === undefined ? {} : { storageState: storage }),
    };
    if (this.options.recording === "fast") return base;
    this.videoDir = mkdtempSync(join(tmpdir(), "replay-video-"));
    assert(this.videoDir.length > 0, "full recording needs a video directory");
    return { ...base, recordVideo: { dir: this.videoDir, size: VIEWPORT } };
  }

  private async installRoutes(context: BrowserContext): Promise<void> {
    assert(this.origin.length > 0, "routes need a target origin");
    await context.route((url) => url.origin !== this.origin, (route) =>
      this.guardRequest(route).catch(() => undefined));
    if (this.engine === "webkit") {
      const targetHost = new URL(this.origin).host;
      await context.routeWebSocket(
        (url) => url.host !== targetHost && isLocalHost(url.hostname),
        (socket) => void socket.close(),
      );
    }
    if (this.faultsLeft.size > 0) {
      await context.route((url) => url.origin === this.origin, (route) => this.applyFault(route));
    }
    assert(this.faultsLeft.size <= FAULTS_MAX, "browser fault rules must stay bounded");
  }

  private noteBlocked(url: string, reason: string): void {
    assert(url.length > 0, "a blocked request needs a URL");
    assert(reason.length > 0, "a blocked request needs a reason");
    this.signals.note(`${reason} and was blocked: ${url}`);
    this.signals.log("blocked", { url: this.signals.cut(url, 400), reason });
  }

  private async guardRequest(route: Route): Promise<void> {
    const request = route.request();
    const url = new URL(request.url());
    const isPage = request.isNavigationRequest() && !isInnerFrame(request);
    const isLocal = url.protocol.startsWith("http") && isLocalHost(url.hostname);
    if (!isPage && !isLocal) return route.continue();
    this.noteBlocked(url.href, isPage ? "navigation left the target" : "request to a private host");
    assert(url.origin !== this.origin, "the target itself is never blocked");
    return route.abort(isPage ? "aborted" : "blockedbyclient");
  }

  private async applyFault(route: Route): Promise<void> {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const rule = (this.options.faults ?? []).find((item) => {
      const wildcard = item.match.endsWith("*");
      const matches = wildcard ? path.startsWith(item.match.slice(0, -1)) : path === item.match;
      const method = item.method ?? null;
      return matches && (this.faultsLeft.get(item.id) ?? 0) > 0 &&
        (method === null || method === request.method().toUpperCase());
    });
    if (rule === undefined) return route.continue();
    const left = (this.faultsLeft.get(rule.id) ?? 0) - 1;
    assert(left >= 0, "fault rule count must not go below zero");
    this.faultsLeft.set(rule.id, left);
    this.signals.log("fault", { ruleId: rule.id, action: rule.action, path, remaining: left });
    if (rule.action === "abort") return route.abort("failed");
    if (rule.action === "status") {
      return route.fulfill({
        status: rule.status, contentType: "text/plain", body: "Replay injected fault",
      });
    }
    await new Promise((done) => setTimeout(done, rule.delayMs));
    return route.continue();
  }

  private adoptPage(page: Page): void {
    assert(this.context !== null, "adopted page needs a context");
    this.openingTab = null;
    if (page.isClosed()) {
      this.signals.note("a new tab opened and closed at once");
      return;
    }
    if (this.current !== null && page.url() === "") {
      this.signals.note("a new tab never loaded a page, as a download does, and was closed");
      void page.close().catch(() => undefined);
      return;
    }
    page.setDefaultTimeout(ACTION_TIMEOUT_MS);
    this.signals.attach(page);
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame()) this.returnToTarget(page);
    });
    page.on("crash", () => { this.lost ??= "the page crashed"; });
    page.on("dialog", (dialog) => void this.answerDialog(dialog));
    page.on("download", (download) =>
      this.signals.note(`download started: ${download.suggestedFilename()}`));
    if (this.current !== null) {
      if (this.context.pages().length > TABS_MAX) {
        this.signals.note(`tab limit of ${TABS_MAX} reached; the new tab was closed`);
        void page.close().catch(() => undefined);
        return;
      }
      this.signals.note("a new tab opened and is now the current tab");
    }
    page.on("close", () => {
      if (this.current === page) this.current = this.context?.pages().at(-1) ?? null;
    });
    this.current = page;
  }

  private isOnTarget(page: Page): boolean {
    if (!URL.canParse(page.url())) return false;
    const url = new URL(page.url());
    assert(url.protocol.length > 0, "page URL needs a protocol");
    return url.origin === this.origin || ["about:", "chrome-error:"].includes(url.protocol);
  }

  private returnToTarget(page: Page): void {
    if (this.isOnTarget(page)) return;
    if (this.returns >= RETURNS_MAX) {
      this.lost ??= "the page kept leaving the target";
      return;
    }
    this.returns += 1;
    assert(this.targetUrl.startsWith(this.origin), "target URL must be on the target origin");
    this.signals.note(`a redirect left the target and was undone: ${page.url()}`);
    this.signals.log("blocked", { url: this.signals.cut(page.url(), 400), reason: "redirect" });
    void page.goto(this.targetUrl, {
      waitUntil: "domcontentloaded", timeout: NAVIGATION_TIMEOUT_MS,
    }).catch(() => undefined);
  }

  private assertOnTarget(page: Page): void {
    assert(this.origin.length > 0, "origin check needs a target origin");
    if (new URL(page.url()).origin !== this.origin) {
      throw new Error("login left the target origin");
    }
  }

  private async answerDialog(dialog: Dialog): Promise<void> {
    const reply = this.dialogReply;
    this.dialogReply = { accept: true, text: null };
    const verb = reply.accept ? "accepted" : "dismissed";
    const message = this.signals.cut(dialog.message(), 300);
    assert(message.length <= 300, "dialog message must stay bounded");
    this.signals.note(`${dialog.type()} dialog "${message}" was ${verb}`);
    this.signals.log("dialog", { type: dialog.type(), message, accepted: reply.accept });
    const answered = reply.accept
      ? dialog.accept(reply.text ?? dialog.defaultValue())
      : dialog.dismiss();
    await answered.catch(() => undefined);
  }

  setDialogReply(accept: boolean, text: string | null): void {
    assert(typeof accept === "boolean", "dialog reply must be a boolean");
    assert(text === null || text.length <= 2_000, "dialog reply text must stay bounded");
    this.dialogReply = { accept, text };
  }

  page(): Page {
    const page = this.current;
    if (this.lost !== null) throw new BrowserLostError(this.lost);
    if (page === null || page.isClosed()) throw new BrowserLostError("every page was closed");
    assert(this.lifecycle.current === "active", "browser page needs an active driver");
    return page;
  }

  pages(): readonly Page[] {
    const pages = this.context?.pages() ?? [];
    assert(pages.length <= TABS_MAX + 1, "browser tabs must stay bounded");
    return pages;
  }

  async selectPage(index: number): Promise<void> {
    const page = this.pages()[index];
    if (page === undefined) throw new Error(`no tab ${index}; there are ${this.pages().length}`);
    assert(!page.isClosed(), "selected tab must be open");
    await page.bringToFront();
    this.current = page;
  }

  async settle(): Promise<void> {
    const end = await this.waitUntilSettled(this.page(), performance.now());
    const isNews = end !== this.lastEnd;
    this.lastEnd = end;
    if (end === "settled") return;
    if (end === "changing") {
      if (isNews) this.signals.note("the page was still changing when it was read");
      return;
    }
    const { requests, streams } = this.signals.requests.takeUnfinished();
    assert(requests >= 0, "unfinished requests are a count");
    assert(streams >= 0, "unfinished streams are a count");
    if (streams > 0) this.signals.note("a response is still streaming; look again for the rest");
    if (requests > 0 || this.openingTab !== null) {
      this.signals.record("stuck", "requests were still running 5 s after the action");
    } else if (streams === 0 && isNews) {
      this.signals.note("the page was still loading data when it was read");
    }
  }

  private async waitUntilSettled(page: Page, startedAtMs: number): Promise<SettleEnd> {
    await page.waitForLoadState("domcontentloaded", { timeout: SETTLE_TIMEOUT_MS })
      .catch(() => undefined);
    let rendersLeft = RENDER_POLLS_MAX;
    for (let poll = 0; poll < SETTLE_POLLS_MAX; poll += 1) {
      const elapsedMs = performance.now() - startedAtMs;
      assert(elapsedMs >= 0, "settle clock must not go backwards");
      if (elapsedMs >= SETTLE_TIMEOUT_MS) break;
      if (elapsedMs >= SETTLE_QUIET_MS && this.isLoaded()) {
        if (this.current !== page) {
          await this.current?.waitForLoadState("domcontentloaded", { timeout: SETTLE_TIMEOUT_MS })
            .catch(() => undefined);
          return "settled";
        }
        if (page.isClosed()) return "settled";
        if (rendersLeft === 0) return "changing";
        rendersLeft -= 1;
        const unchangedMs = await unchangedForMs(page, SETTLE_TIMEOUT_MS - elapsedMs);
        if (unchangedMs >= SETTLE_QUIET_MS && this.isLoaded()) return "settled";
      }
      await new Promise((done) => setTimeout(done, SETTLE_POLL_MS));
    }
    assert(rendersLeft >= 0, "render polls must stay bounded");
    return this.isLoaded() ? "changing" : "loading";
  }

  private isLoaded(): boolean {
    const quietMs = this.signals.requests.quietForMs();
    assert(quietMs >= 0, "network quiet time must be non-negative");
    return this.openingTab === null && quietMs >= SETTLE_QUIET_MS;
  }

  async hasPasswordField(): Promise<boolean> {
    this.lifecycle.assertActive();
    const count = await this.page().locator("input[type=password]:visible").count()
      .catch(() => 1);
    assert(count >= 0, "password fields are a count");
    return count > 0;
  }

  private async snapshot(): Promise<BrowserSnapshot> {
    const page = this.page();
    const tree = await page.ariaSnapshot({ mode: "ai", timeout: SNAPSHOT_TIMEOUT_MS });
    const text = await page.evaluate(() => document.body?.innerText ?? "");
    const snapshot: BrowserSnapshot = {
      url: page.url(),
      title: (await page.title()).slice(0, 500),
      tree: tree.slice(0, SNAPSHOT_TREE_CHARS_MAX),
      text: text.replace(/[ \t]+/g, " ").slice(0, SNAPSHOT_TEXT_CHARS_MAX),
      viewport: page.viewportSize() ?? VIEWPORT,
    };
    assertBrowserSnapshot(snapshot);
    this.lastTree = snapshot.tree;
    return snapshot;
  }

  private async screenshot(stepSeq: number): Promise<string | null> {
    assert(Number.isInteger(stepSeq) && stepSeq >= 0, "screenshot needs a step sequence");
    const relative = `steps/${String(stepSeq).padStart(4, "0")}.jpg`;
    const path = join(this.options.artifactsDir, relative);
    await this.page().screenshot({ path, type: "jpeg", quality: 70, timeout: SETTLE_TIMEOUT_MS })
      .catch(() => undefined);
    assert(!relative.startsWith("/"), "screenshot path must be relative");
    return existsSync(path) ? relative : null;
  }

  private async isSecretField(
    args: Record<string, unknown>,
    target: ElementTarget | null,
  ): Promise<boolean | null> {
    if (SECRET_LABEL_PATTERN.test(target?.targetLabel ?? "")) return true;
    const element = await resolveElement(this.page(), args, this.refMode).catch(() => null);
    if (element === null) return null;
    const kind = await element.getAttribute("type", { timeout: SETTLE_TIMEOUT_MS })
      .catch(() => "password");
    assert(kind === null || typeof kind === "string", "a field type is text");
    return kind?.toLowerCase() === "password";
  }

  private async perform(
    name: string,
    args: Record<string, unknown>,
    stepSeq: number,
  ): Promise<BrowserObservation> {
    const action = assertBrowserAction(name);
    this.lifecycle.assertActive();
    const startedAtMs = performance.now();
    this.signals.requests.beginAction();
    const ref = args["ref"];
    let target: ElementTarget | null = null;
    let error: string | null = null;
    let summary = `${action} failed`;
    let secret = false;
    try {
      if (typeof ref === "string" && this.refMode === "snapshot") {
        target = describeRef(this.lastTree, ref);
      }
      const isSecret = action === "type" && await this.isSecretField(args, target);
      secret = isSecret !== false;
      if (isSecret === true) this.options.onSecret?.(String(args["text"] ?? ""));
      summary = await performAction(this, action, args, target);
      await this.settle();
    } catch (caught) {
      if (caught instanceof BrowserLostError) throw caught;
      const message = caught instanceof Error ? caught.message : String(caught);
      error = errorText(this.signals.cut(message, ERROR_CHARS_MAX * 2));
    }
    let snapshot = await this.snapshot().catch(() => null);
    if (this.openingTab !== null) {
      await this.settle();
      snapshot = await this.snapshot().catch(() => null);
    }
    if (this.lost !== null) throw new BrowserLostError(this.lost);
    const screenshot = await this.screenshot(stepSeq).catch(() => null);
    const durationMs = Math.round(performance.now() - startedAtMs);
    assert(durationMs >= 0, "browser action duration must be non-negative");
    return {
      ok: error === null,
      summary: this.signals.cut(summary, 300),
      error,
      durationMs,
      screenshot,
      snapshot,
      target,
      secret,
      signals: this.signals.takeFresh(),
    };
  }

  async login(spec: RoleLoginSpec, credentials: RoleCredentials): Promise<AuthObservation> {
    assert(credentials.username.length > 0, "role login needs a username");
    assert(credentials.password.length > 0, "role login needs a password");
    this.lifecycle.assertActive();
    let error: string | null = null;
    try {
      const page = this.page();
      const url = new URL(spec.path, this.targetUrl);
      if (url.origin !== this.origin) throw new Error("login path escapes target origin");
      await page.goto(url.toString(), {
        waitUntil: "domcontentloaded", timeout: NAVIGATION_TIMEOUT_MS,
      });
      await this.settle();
      this.assertOnTarget(page);
      await page.locator(spec.usernameSelector).first().fill(credentials.username);
      this.assertOnTarget(page);
      await page.locator(spec.passwordSelector).first().fill(credentials.password);
      this.assertOnTarget(page);
      await page.locator(spec.submitSelector).first().click();
      await this.settle();
      this.assertOnTarget(page);
      const path = new URL(page.url()).pathname;
      if (spec.successPath !== null && !path.startsWith(spec.successPath)) {
        throw new Error(`login ended on ${path}, expected ${spec.successPath}`);
      }
    } catch (caught) {
      error = errorText(caught, [credentials.password, credentials.username]);
    }
    const snapshot = await this.snapshot().catch(() => null);
    const screenshot = await this.screenshot(0).catch(() => null);
    return { ok: error === null, error, snapshot, screenshot };
  }

  async storageState(): Promise<StorageState> {
    assert(this.context !== null, "storage state needs an open context");
    this.lifecycle.assertActive();
    const full = await this.context.storageState({ indexedDB: true });
    if (JSON.stringify(full).length <= STORAGE_CHARS_MAX) return full;
    const { cookies, origins } = await this.context.storageState();
    const fits = JSON.stringify({ cookies, origins }).length <= STORAGE_CHARS_MAX;
    return fits ? { cookies, origins } : { cookies: cookies.slice(0, COOKIES_MAX), origins: [] };
  }

  detectors(): BrowserDetectors {
    return this.signals.detectors();
  }

  async cancel(): Promise<void> {
    await this.close();
  }

  close(): Promise<BrowserToolArtifacts> {
    this.closing ??= this.finish().finally(() => this.egress.close());
    return this.closing;
  }

  private async finish(): Promise<BrowserToolArtifacts> {
    this.options.signal?.removeEventListener("abort", this.onAbort);
    const nothing = { video: null, trace: null, timeline: null };
    if (!this.lifecycle.close()) return nothing;
    const context = this.context;
    const video = this.current?.video() ?? null;
    if (context === null) return nothing;
    await this.stopWorkerWatch?.();
    const timeline = await this.saveTimeline();
    const trace = await this.saveTrace(context);
    const closed = context.close().catch(() => undefined);
    await Promise.race([closed, new Promise((done) => setTimeout(done, CLOSE_TIMEOUT_MS))]);
    this.context = null;
    this.current = null;
    let savedVideo: string | null = null;
    if (video !== null) {
      const path = join(this.options.artifactsDir, "video.webm");
      await video.saveAs(path).catch(() => undefined);
      savedVideo = existsSync(path) ? "video.webm" : null;
      if (savedVideo !== null) keepPrivate(path);
    }
    if (this.videoDir !== null) rmSync(this.videoDir, { recursive: true, force: true });
    assert(this.lifecycle.current === "closed", "closed browser must be in the closed state");
    return { video: savedVideo, trace, timeline };
  }

  private async saveTimeline(): Promise<string | null> {
    if (this.timeline === null) return null;
    const name = "timeline.json";
    const path = join(this.options.artifactsDir, name);
    assert(this.options.recording === "full", "only a full recording has a timeline");
    await this.timeline.save(path, this.current).catch(() => undefined);
    assert(!name.startsWith("/"), "a timeline path must be relative");
    return existsSync(path) ? name : null;
  }

  private async saveTrace(context: BrowserContext): Promise<string | null> {
    assert(this.options.artifactsDir.length > 0, "trace needs an artifacts directory");
    if (this.options.recording === "fast") return null;
    const partial = join(this.options.artifactsDir, "trace.partial.zip");
    const path = join(this.options.artifactsDir, "trace.zip");
    const stopped = context.tracing.stop({ path: partial }).catch(() => undefined);
    await Promise.race([stopped, new Promise((done) => setTimeout(done, CLOSE_TIMEOUT_MS))]);
    if (!existsSync(partial)) return null;
    keepPrivate(partial);
    renameSync(partial, path);
    assert(existsSync(path), "saved trace must exist");
    return "trace.zip";
  }
}
