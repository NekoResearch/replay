import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  chromium,
  firefox as firefoxBrowser,
  webkit as webkitBrowser,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
  type Response,
} from "playwright-core";
import {
  BROWSER_ACTIONS,
  assertBrowserAction,
  assertBrowserEngine,
  createBrowserDescriptor,
  DriverLifecycle,
  type AuthCapability,
  type AuthObservation,
  type BrowserToolArtifacts,
  type BrowserCapability,
  type RoleCredentials,
  type RoleLoginSpec,
  type BrowserEngine,
  type BrowserObservation,
  type BrowserStability,
  type DriverDescriptor,
  type DriverLifecycleState,
} from "../verifier/contracts.ts";
import { chromiumStatus, requireChromium } from "./chromium.ts";
import { assert } from "../manifest.ts";
import type { SymbolExtractor } from "../core/invariants/profile.ts";
import type { DataValue } from "../core/invariants/expression.ts";
import {
  extractBrowserSymbols,
  pushResponseRecord,
  truncateNetworkBody,
  type NetworkResponseRecord,
} from "./observers.ts";
import {
  VIEWPORT_HEIGHT_MAX,
  VIEWPORT_HEIGHT_MIN,
  VIEWPORT_WIDTH_MAX,
  VIEWPORT_WIDTH_MIN,
} from "../core/limits.ts";
import type { BrowserDetectors, HttpOracleResponse } from "../verifier/oracle.ts";
import type { DeadlineView } from "../core/time-budget.ts";
import type { FaultRule } from "../verifier/profile.ts";
import type { BrowserSnapshot, BrowserSnapshotElement } from "./types.ts";

interface ResolvedTarget {
  readonly locator: Locator;
  readonly ref: string;
}

type PlaywrightBrowserType = typeof chromium;
interface SharedBrowserEntry {
  browser: Browser | null;
  launch: Promise<Browser> | null;
}
const sharedBrowsers = new Map<BrowserEngine, SharedBrowserEntry>();
const dedicatedBrowsers = new Map<string, Promise<Browser>>();
const DEDICATED_BROWSERS_MAX = 32;
const BROWSER_KEY_PATTERN = /^[A-Za-z0-9_.:-]{1,120}$/;
const PLAYWRIGHT_BROWSERS: Readonly<Record<BrowserEngine, PlaywrightBrowserType>> = {
  chromium,
  firefox: firefoxBrowser,
  webkit: webkitBrowser,
};

async function acquireDedicatedBrowser(
  key: string,
  engine: BrowserEngine,
  engineFactory?: (engine: BrowserEngine) => Promise<Browser>,
): Promise<Browser> {
  assert(BROWSER_KEY_PATTERN.test(key), "dedicated browser key must be valid");
  assert(dedicatedBrowsers.size <= DEDICATED_BROWSERS_MAX, "dedicated browser map bounded");
  const existing = dedicatedBrowsers.get(key);
  if (existing !== undefined) {
    const browser = await existing;
    if (browser.isConnected()) {
      return browser;
    }
    dedicatedBrowsers.delete(key);
  }
  if (dedicatedBrowsers.size >= DEDICATED_BROWSERS_MAX) {
    throw new Error("dedicated verification browser limit reached");
  }
  const launched = engineFactory !== undefined
    ? engineFactory(engine)
    : requireEngineInstalled(engine).then(() =>
      PLAYWRIGHT_BROWSERS[engine].launch({
        headless: true,
        args: ["--no-sandbox", "--disable-dev-shm-usage"],
      })
    );
  const pending = launched.then((browser) => {
    browser.on("disconnected", () => {
      if (dedicatedBrowsers.get(key) === pending) {
        dedicatedBrowsers.delete(key);
      }
    });
    return browser;
  }).catch((error) => {
    if (dedicatedBrowsers.get(key) === pending) {
      dedicatedBrowsers.delete(key);
    }
    throw error;
  });
  dedicatedBrowsers.set(key, pending);
  assert(dedicatedBrowsers.size <= DEDICATED_BROWSERS_MAX, "dedicated browser map bounded");
  return pending;
}

export async function releaseDedicatedBrowser(key: string): Promise<void> {
  assert(BROWSER_KEY_PATTERN.test(key), "dedicated browser key must be valid");
  const pending = dedicatedBrowsers.get(key);
  if (pending === undefined) return;
  dedicatedBrowsers.delete(key);
  try {
    const browser = await pending;
    await browser.close();
  } catch {
    void pending;
  }
  assert(!dedicatedBrowsers.has(key), "dedicated browser must be released");
}

export async function closeSharedBrowsers(): Promise<void> {
  assert(sharedBrowsers instanceof Map, "shared browser cache must exist");
  const dedicatedEntries = [...dedicatedBrowsers.entries()];
  dedicatedBrowsers.clear();
  for (const [key, pending] of dedicatedEntries) {
    try {
      const browser = await pending;
      await browser.close();
    } catch {
      void key;
    }
  }
  const entries = [...sharedBrowsers.values()];
  assert(entries.length <= 3, "shared browser entries bounded before close");
  sharedBrowsers.clear();
  for (const entry of entries) {
    const pending = entry.launch;
    const launched = pending === null ? null : await pending.catch(() => null);
    const browser = entry.browser ?? launched;
    entry.browser = null;
    entry.launch = null;
    if (browser !== null) {
      try {
        await browser.close();
      } catch {
        void browser;
      }
    }
  }
  assert(sharedBrowsers.size === 0, "shared browser cache must be empty after close");
  assert(entries.length <= 3, "shared browser close stays bounded by engine count");
}

async function requireEngineInstalled(engine: BrowserEngine): Promise<void> {
  assert(engine.length > 0, "browser engine must not be empty");
  assertBrowserEngine(engine);
  if (engine === "chromium") {
    requireChromium();
    return;
  }
  const browserType = PLAYWRIGHT_BROWSERS[engine];
  const executablePath = browserType.executablePath();
  if (existsSync(executablePath)) {
    return;
  }
  const version = chromiumStatus().version;
  throw new Error(
    `Browser engine ${engine} is not installed at ${executablePath}. ` +
      `Run "bunx playwright-core@${version} install ${engine}" to install it.`,
  );
}

async function acquireSharedBrowser(
  engine: BrowserEngine,
  engineFactory?: (engine: BrowserEngine) => Promise<Browser>,
): Promise<Browser> {
  assertBrowserEngine(engine);
  if (engineFactory !== undefined) {
    const injected = await engineFactory(engine);
    assert(injected !== null && typeof injected === "object", "engine factory must return browser");
    return injected;
  }
  await requireEngineInstalled(engine);
  let entry = sharedBrowsers.get(engine);
  if (entry === undefined) {
    entry = { browser: null, launch: null };
    sharedBrowsers.set(engine, entry);
  }
  assert(sharedBrowsers.size <= 3, "shared browser cache must stay bounded by engine count");
  if (entry.browser !== null && entry.browser.isConnected()) {
    return entry.browser;
  }
  if (entry.launch !== null) {
    return entry.launch;
  }
  const browserType = PLAYWRIGHT_BROWSERS[engine];
  entry.launch = browserType
    .launch({ headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] })
    .then((browser) => {
      assert(entry !== undefined, "shared browser entry must exist");
      entry.browser = browser;
      entry.launch = null;
      browser.on("disconnected", () => {
        if (entry.browser === browser) {
          entry.browser = null;
        }
      });
      return browser;
    })
    .catch((error: unknown) => {
      entry.launch = null;
      throw error;
    });
  return entry.launch;
}

export interface BrowserToolOutcome extends BrowserObservation {
  readonly screenshot: string | null;
  readonly snapshot: BrowserSnapshot | null;
}

export type BrowserLogChannel = "console" | "network" | "pageerror" | "blocked" | "fault";

export interface BrowserLogEntry {
  readonly channel: BrowserLogChannel;
  readonly data: Record<string, unknown>;
}

export interface BrowserOptions {
  readonly targetUrl: string;
  readonly sessionId: string;
  readonly artifactsDir: string;
  readonly recording: "full" | "fast";
  readonly engine?: BrowserEngine;
  readonly engineFactory?: (engine: BrowserEngine) => Promise<Browser>;
  readonly faults?: readonly FaultRule[];
  readonly symbolExtractors?: Readonly<Record<string, SymbolExtractor>>;
  readonly actionWaitMs?: number;
  readonly eventualConsistencyMs?: number;
  readonly isIgnoredRoute?: (route: string) => boolean;
  readonly isolated?: boolean;
  readonly browserKey?: string;
  readonly launchTimeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly onLog: (entry: BrowserLogEntry) => void;
}

export type BrowserArtifacts = BrowserToolArtifacts;

const REF_PATTERN = /^e\d{1,4}$/;
function boundSnapshotSymbols(
  symbols: Readonly<Record<string, DataValue>>,
): Readonly<Record<string, DataValue>> {
  assert(typeof symbols === "object" && symbols !== null, "snapshot symbols need object");
  const keys = Object.keys(symbols).sort().slice(0, 128);
  const bounded: Record<string, DataValue> = {};
  let bytes = 2;
  for (const key of keys) {
    const value = symbols[key];
    if (value === undefined) continue;
    const entry = JSON.stringify([key, value]);
    if (entry.length > 180_000) continue;
    if (bytes + entry.length > 180_000) break;
    bounded[key] = value;
    bytes += entry.length;
  }
  assert(Object.keys(bounded).length <= 128, "bounded snapshot symbols count");
  return bounded;
}

function snapshotLoadingElement(element: BrowserSnapshot["elements"][number]): boolean {
  assert(element !== null && typeof element === "object", "loading element must be an object");
  assert(typeof element.role === "string" && typeof element.label === "string",
    "loading element role and label must be text");
  const ariaBusy = typeof element.detail === "string" && element.detail.includes("aria-busy=true");
  return /^(loading|spinner|progressbar)$/i.test(element.role) || ariaBusy ||
    /^(?:loading|please wait)(?:[.!\u2026]*)$/i.test(element.label.trim());
}

export function genericSnapshotSymbols(snapshot: Pick<BrowserSnapshot, "elements" | "text">): {
  readonly "page.ready": boolean;
  readonly "page.loading": boolean;
  readonly "page.content": boolean;
} {
  assert(snapshot !== null && typeof snapshot === "object", "generic symbols need snapshot");
  assert(Array.isArray(snapshot.elements), "snapshot elements must be an array");
  const pageText = snapshot.text.trim();
  const textIsLoading = /^(?:loading|please wait)(?:[.!\u2026]*)$/i.test(pageText);
  const loading = snapshot.elements.some(snapshotLoadingElement) || textIsLoading;
  const content = snapshot.elements.some((element) => !snapshotLoadingElement(element)) ||
    (pageText.length > 0 && !textIsLoading);
  const ready = !loading && content;
  assert(typeof ready === "boolean" && typeof loading === "boolean", "generic symbol result");
  assert(snapshot.text.length <= 100_000, "snapshot text bounded for generic symbols");
  assert(snapshot.elements.length <= 500, "snapshot elements bounded for generic symbols");
  return { "page.ready": ready, "page.loading": loading, "page.content": content };
}
const MAX_TEXT_CHARS = 5_000;
const MAX_SNAPSHOT_CHARS = 12_000;
const MAX_ELEMENTS = 90;
const MAX_LOADING_ELEMENTS = 8;
const LOADING_SELECTORS = [
  '[role="progressbar"]',
  '[aria-busy="true"]',
];
const ACTION_WAIT_MS = 250;
const CLICK_TIMEOUT_MS = 12_000;
const SEMANTIC_WAIT_MS = 1_500;
const NAV_TIMEOUT_MS = 15_000;
const RESOURCE_ERROR_PATTERN = /^Failed to load resource: /;

export function isBrowserResourceLoadError(text: string): boolean {
  assert(typeof text === "string", "console text must be a string");
  assert(text.length >= 0 && text.length <= 100_000, "console text bounded");
  return RESOURCE_ERROR_PATTERN.test(text);
}
const MAX_SCROLL_PX = 2_000;
const MAX_LAYOUT_WARNINGS = 12;
const KEY_NAMES = [
  "Enter",
  "Escape",
  "Tab",
  "Backspace",
  "Delete",
  "Space",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  "Control\\+[a-z]",
  "Meta\\+[a-z]",
  "Alt\\+[a-z]",
];
const KEY_PATTERN = new RegExp(`^(${KEY_NAMES.join("|")})$`);
const ELEMENT_SELECTORS = [
  "a[href]",
  "button",
  "input",
  "select",
  "textarea",
  "summary",
  "canvas",
  '[role="button"]',
  '[role="link"]',
  '[role="tab"]',
  '[role="menuitem"]',
  '[role="checkbox"]',
  '[role="switch"]',
  '[role="radio"]',
  '[contenteditable="true"]',
  "[onclick]",
];


const CURSOR_OVERLAY_SCRIPT = String.raw`(() => {
  if (window.top !== window) {
    return;
  }
  const attach = () => {
    if (document.getElementById("replay-cursor")) {
      return;
    }
    const style = document.createElement("style");
    style.setAttribute("data-replay-cursor-style", "");
    style.textContent = [
      "#replay-cursor{position:fixed;left:50vw;top:50vh;width:24px;height:24px;",
      "margin-left:-4px;margin-top:-2px;z-index:2147483647;pointer-events:none;",
      "transition:left 90ms linear,top 90ms linear;will-change:left,top;}",
      "#replay-cursor svg{display:block;width:24px;height:24px;",
      "filter:drop-shadow(0 2px 3px rgba(0,0,0,.45));",
      "transition:transform 80ms ease-out;transform-origin:4px 2px;}",
      "#replay-cursor.replay-cursor-down svg{transform:scale(.84);}",
      "#replay-cursor::after{content:'';position:absolute;left:4px;top:2px;",
      "width:22px;height:22px;border-radius:9999px;",
      "border:2px solid rgba(59,130,246,.9);opacity:0;",
      "transform:translate(-11px,-11px);pointer-events:none;}",
      "#replay-cursor.replay-cursor-pulse::after{",
      "animation:replay-cursor-pulse 320ms ease-out forwards;}",
      "@keyframes replay-cursor-pulse{",
      "0%{opacity:.9;transform:translate(-11px,-11px) scale(.25);}",
      "100%{opacity:0;transform:translate(-11px,-11px) scale(1.8);}}",
    ].join("");
    const cursor = document.createElement("div");
    cursor.id = "replay-cursor";
    cursor.setAttribute("aria-hidden", "true");
    cursor.innerHTML =
      '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">' +
      '<path d="M4 2 L4 19.5 L9.3 14.7 L12.8 22.5 L16.2 20.9 ' +
      'L12.8 13.1 L19.5 12.8 Z" fill="#ffffff" stroke="#111827" ' +
      'stroke-width="1.6" stroke-linejoin="round"/></svg>';
    document.documentElement.appendChild(style);
    document.documentElement.appendChild(cursor);
    let pulseTimer = 0;
    const place = (x, y) => {
      cursor.style.left = String(x) + "px";
      cursor.style.top = String(y) + "px";
    };
    window.addEventListener("mousemove", (event) => place(event.clientX, event.clientY), true);
    window.addEventListener("mousedown", (event) => {
      place(event.clientX, event.clientY);
      cursor.classList.add("replay-cursor-down");
    }, true);
    window.addEventListener("mouseup", () => {
      cursor.classList.remove("replay-cursor-down");
    }, true);
    window.addEventListener("click", (event) => {
      place(event.clientX, event.clientY);
      cursor.classList.remove("replay-cursor-pulse");
      void cursor.offsetWidth;
      cursor.classList.add("replay-cursor-pulse");
      window.clearTimeout(pulseTimer);
      pulseTimer = window.setTimeout(
        () => cursor.classList.remove("replay-cursor-pulse"),
        360,
      );
    }, true);
    place(Math.round(window.innerWidth / 2), Math.round(window.innerHeight / 2));
  };
  if (document.documentElement) {
    attach();
  } else {
    window.addEventListener("DOMContentLoaded", attach, { once: true });
  }
})()`;

const SNAPSHOT_SCRIPT = String.raw`(() => {
  const SELECTOR = ${JSON.stringify(ELEMENT_SELECTORS.join(","))};
  const LOADING_SELECTOR = ${JSON.stringify(LOADING_SELECTORS.join(","))};
  const norm = (value) => (value || "").replace(/\s+/g, " ").trim();
  const ancestorHidden = (node) => {
    let ancestor = node.parentElement;
    for (let depth = 0; depth < 1024 && ancestor; depth += 1) {
      const style = getComputedStyle(ancestor);
      if (style.display === "none" || style.visibility === "hidden" ||
          Number(style.opacity) === 0) return true;
      ancestor = ancestor.parentElement;
    }
    return ancestor !== null;
  };
  document.querySelectorAll("[data-replay-ref]").forEach((node) => {
    node.removeAttribute("data-replay-ref");
  });
  const elements = [];
  const seen = new Set();
  let index = 1;
  const captureNode = (node, forceLoading) => {
    if (index > ${MAX_ELEMENTS} || seen.has(node)) return;
    seen.add(node);
    const rect = node.getBoundingClientRect(); const style = getComputedStyle(node);
    const explicitRole = (node.getAttribute("role") || "").toLowerCase();
    const structuralLoading = explicitRole === "progressbar" ||
      node.getAttribute("aria-busy") === "true";
    const invisible = style.visibility === "hidden" || style.display === "none" ||
      Number(style.opacity) === 0 || ancestorHidden(node);
    if (invisible || ((rect.width <= 0 || rect.height <= 0) && !structuralLoading &&
        !forceLoading)) return;
    const tag = node.tagName.toLowerCase();
    const ref = "e" + index++;
    node.setAttribute("data-replay-ref", ref);
    let role = node.getAttribute("role") || tag;
    let inputButton = false;
    if (tag === "input") {
      const type = (node.getAttribute("type") || "text").toLowerCase();
      if (type === "checkbox" || type === "radio") role = type;
      else if (type === "submit" || type === "button" || type === "reset" || type === "image") {
        role = "button"; inputButton = true;
      } else role = "textbox";
    } else if (tag === "select") role = "combobox";
    else if (tag === "textarea") role = "textbox";
    else if (tag === "a") role = "link";
    else if (tag === "button" || tag === "summary") role = "button";
    const inputLabel = inputButton ? (node.getAttribute("value") || "Submit") : "";
    const labelSource = node.getAttribute("aria-label") || node.getAttribute("title") ||
      inputLabel || node.innerText || node.getAttribute("placeholder") ||
      node.getAttribute("name") || node.getAttribute("alt") ||
      (tag === "canvas" ? "[canvas]" : "");
    const label = norm(labelSource).slice(0, 140);
    const detail = [];
    if (node.getAttribute("aria-busy") === "true") detail.push("aria-busy=true");
    if (tag === "input" || tag === "textarea") {
      const placeholder = node.getAttribute("placeholder");
      const value = "value" in node ? String(node.value || "") : "";
      if (placeholder) detail.push("placeholder=" + JSON.stringify(placeholder.slice(0, 60)));
      if (value) detail.push("value=" + JSON.stringify(value.slice(0, 60)));
      if (node.checked) detail.push("checked");
    }
    if (tag === "a") {
      const href = node.getAttribute("href");
      if (href) detail.push("href=" + JSON.stringify(href.slice(0, 100)));
    }
    if (node.disabled === true) detail.push("disabled");
    elements.push({ ref, role, label, detail: detail.join(" ") });
  };
  let inspected = 0;
  for (const node of document.querySelectorAll(SELECTOR)) {
    if (inspected >= 4000 || index > ${MAX_ELEMENTS}) break;
    inspected += 1;
    captureNode(node, false);
  }
  let loadingCaptured = 0;
  let loadingInspected = 0;
  for (const node of document.querySelectorAll(LOADING_SELECTOR)) {
    if (loadingInspected >= 512 || loadingCaptured >= ${MAX_LOADING_ELEMENTS} ||
        index > ${MAX_ELEMENTS}) break;
    loadingInspected += 1;
    const before = elements.length;
    captureNode(node, true);
    if (elements.length > before) loadingCaptured += 1;
  }
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  const layout = [];
  const vpLabel = viewport.width + "x" + viewport.height;
  if (document.documentElement.scrollWidth > viewport.width + 2) {
    layout.push(
      "horizontal-overflow scrollWidth=" + document.documentElement.scrollWidth +
      " viewport=" + vpLabel,
    );
  }
  const TEXT_SELECTOR =
    "a,button,span,div,p,li,td,th,label,h1,h2,h3,h4,h5,strong,small,em,time";
  const boxes = [];
  for (const node of document.querySelectorAll(TEXT_SELECTOR)) {
    if (boxes.length >= 140 || layout.length >= ${MAX_LAYOUT_WARNINGS}) {
      break;
    }
    let ownText = "";
    for (const child of node.childNodes) {
      if (child.nodeType === 3) {
        ownText += child.nodeValue || "";
      }
    }
    const text = norm(ownText).slice(0, 60);
    if (text.length === 0) {
      continue;
    }
    const rect = node.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) {
      continue;
    }
    const style = getComputedStyle(node);
    if (style.visibility === "hidden" || style.display === "none" ||
        Number(style.opacity) === 0) {
      continue;
    }
    const tag = node.tagName.toLowerCase();
    let overlay = false;
    let ancestor = node;
    for (let depth = 0; depth < 8 && ancestor; depth++) {
      const position = getComputedStyle(ancestor).position;
      if (position === "fixed" || position === "absolute") {
        overlay = true;
        break;
      }
      ancestor = ancestor.parentElement;
    }
    boxes.push({ node, text, tag, rect, overlay });
    const left = Math.round(rect.left);
    const right = Math.round(rect.right);
    if (rect.right > viewport.width + 2 || rect.left < -2) {
      layout.push(
        "clipped " + tag + " \"" + text + "\" x=" + left + ".." + right +
        " viewport=" + vpLabel,
      );
      continue;
    }
    const clippedX = style.overflowX === "hidden" || style.overflowX === "clip" ||
      style.textOverflow === "ellipsis";
    if (clippedX && node.scrollWidth > node.clientWidth + 2) {
      layout.push(
        "truncated " + tag + " \"" + text + "\" scrollWidth=" + node.scrollWidth +
        " clientWidth=" + node.clientWidth,
      );
    }
  }
  for (let i = 0; i < boxes.length && layout.length < ${MAX_LAYOUT_WARNINGS}; i++) {
    const a = boxes[i];
    for (let j = i + 1; j < boxes.length && layout.length < ${MAX_LAYOUT_WARNINGS}; j++) {
      const b = boxes[j];
      if (a.overlay || b.overlay || a.node.contains(b.node) || b.node.contains(a.node)) {
        continue;
      }
      const x1 = Math.max(a.rect.left, b.rect.left);
      const y1 = Math.max(a.rect.top, b.rect.top);
      const x2 = Math.min(a.rect.right, b.rect.right);
      const y2 = Math.min(a.rect.bottom, b.rect.bottom);
      if (x2 - x1 < 3 || y2 - y1 < 3) {
        continue;
      }
      const overlap = (x2 - x1) * (y2 - y1);
      const minArea = Math.min(
        a.rect.width * a.rect.height,
        b.rect.width * b.rect.height,
      );
      if (minArea <= 0 || overlap / minArea < 0.2) {
        continue;
      }
      layout.push("overlap \"" + a.text + "\" with \"" + b.text + "\"");
      break;
    }
  }
  const bodyText = (document.body ? document.body.innerText : "")
    .split(/\n+/)
    .map((line) => norm(line))
    .filter((line) => line.length > 0)
    .join("\n");
  return {
    url: location.href,
    title: document.title || "",
    elements,
    text: bodyText.slice(0, ${MAX_TEXT_CHARS}),
    viewport,
    layout,
  };
})()`;

export function formatSnapshot(snapshot: BrowserSnapshot): string {
  assert(snapshot.url.length > 0, "snapshot needs a URL");
  assert(Array.isArray(snapshot.elements), "snapshot elements must be an array");
  assert(typeof snapshot.text === "string", "snapshot text must be a string");
  assert((snapshot.layout?.length ?? 0) <= MAX_LAYOUT_WARNINGS, "layout warnings bounded");
  const lines = [
    `URL: ${snapshot.url}`,
    `TITLE: ${snapshot.title || "(none)"}`,
  ];
  if (snapshot.viewport !== undefined) {
    lines.push(`VIEWPORT: ${snapshot.viewport.width}x${snapshot.viewport.height}`);
  }
  if ((snapshot.layout?.length ?? 0) > 0) {
    lines.push("LAYOUT WARNINGS:");
    for (const warning of snapshot.layout ?? []) {
      lines.push(`- ${warning.slice(0, 240)}`);
    }
  }
  lines.push("", "INTERACTIVE:");
  for (const element of snapshot.elements) {
    const detail = element.detail.length > 0 ? ` ${element.detail}` : "";
    lines.push(`[${element.ref}] ${element.role} "${element.label}"${detail}`);
  }
  lines.push("", "PAGE TEXT:", snapshot.text || "(empty)");
  const text = lines.join("\n");
  return text.length > MAX_SNAPSHOT_CHARS ? `${text.slice(0, MAX_SNAPSHOT_CHARS)}\n...` : text;
}

function errorMessage(error: unknown): string {
  assert(error !== undefined, "error message input must exist");
  const message = (error instanceof Error ? error.message : String(error)).slice(0, 500);
  assert(message.length <= 500, "browser error message must stay bounded");
  return message;
}

function truncate(value: string, limit: number): string {
  assert(typeof value === "string", "truncate input must be text");
  assert(limit > 0 && limit <= 1_000_000, "truncate limit must be positive and bounded");
  return value.length > limit ? `${value.slice(0, limit)}...` : value;
}

function normalizeAgentUrl(targetUrl: string): string {
  assert(targetUrl.length > 0 && targetUrl.length <= 2_000, "target URL must be bounded");
  assert(targetUrl.startsWith("http://") || targetUrl.startsWith("https://"),
    "target URL must be absolute HTTP");
  const parsed = new URL(targetUrl);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("target URL must use http or https");
  }
  return parsed.toString();
}

function sanitizeLoginError(error: unknown, credentials: RoleCredentials): string {
  assert(error !== undefined, "login error must exist");
  assert(credentials !== null && typeof credentials.username === "string",
    "role credentials must be valid");
  const raw = error instanceof Error ? error.message : String(error);
  assert(raw.length >= 0, "login error length must be non-negative");
  let clean = raw;
  if (credentials.username.length > 0) {
    clean = clean.split(credentials.username).join("***");
  }
  if (credentials.password.length > 0) {
    clean = clean.split(credentials.password).join("***");
  }
  return truncate(clean, 300);
}

export class BrowserDriver implements BrowserCapability, AuthCapability {
  readonly descriptor: DriverDescriptor;
  private readonly targetUrl: string;
  private readonly origin: string;
  private readonly artifactsDir: string;
  private readonly recording: "full" | "fast";
  private readonly engine: BrowserEngine;
  private readonly engineFactory: ((engine: BrowserEngine) => Promise<Browser>) | undefined;
  private readonly faults: readonly FaultRule[];
  private readonly faultRemaining = new Map<string, number>();
  private readonly onLog: (entry: BrowserLogEntry) => void;
  private readonly lifecycle = new DriverLifecycle();
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  private tempVideoDir: string | null = null;
  private tracingStarted = false;
  private blockedRequests = 0;
  private consoleErrors = 0;
  private readonly consoleErrorDetails: string[] = [];
  private readonly pageErrorDetails: string[] = [];
  private readonly httpErrorDetails: string[] = [];
  private readonly http4xxDetails: string[] = [];
  private readonly requestFailureDetails: string[] = [];
  private layoutIssueDetails: string[] = [];
  private readonly symbolExtractors: Readonly<Record<string, SymbolExtractor>>;
  private readonly needsNetworkSymbols: boolean;
  private readonly responseRecords: NetworkResponseRecord[] = [];
  private readonly networkPathRecords: string[] = [];
  private readonly pendingResponses = new Set<Promise<void>>();
  private readonly actionWaitMs: number;
  private readonly eventualConsistencyMs: number;
  private readonly isIgnoredRoute: ((route: string) => boolean) | null;
  private readonly isolated: boolean;
  private readonly browserKey: string | null;
  private readonly launchTimeoutMs: number;
  private readonly signal: AbortSignal | null;
  private cancelled = false;
  private abortListener: (() => void) | null = null;
  private ownedBrowser: Browser | null = null;
  private activeDeadline: DeadlineView | null = null;
  private lastStability: BrowserStability = "settled";
  private readonly stuckLoadingDetails: string[] = [];
  private lastRefs = new Map<string, BrowserSnapshotElement>();
  private closedArtifacts: BrowserArtifacts | null = null;

  constructor(options: BrowserOptions) {
    assert(options.sessionId.length > 0, "browser needs a session id");
    this.targetUrl = normalizeAgentUrl(options.targetUrl);
    this.origin = new URL(this.targetUrl).origin;
    this.artifactsDir = options.artifactsDir;
    this.recording = options.recording;
    this.engine = assertBrowserEngine(options.engine ?? "chromium");
    this.engineFactory = options.engineFactory;
    this.faults = options.faults ?? [];
    this.symbolExtractors = options.symbolExtractors ?? {};
    this.needsNetworkSymbols = Object.values(this.symbolExtractors).some((extractor) =>
      extractor.from === "network" || extractor.from === "json" || extractor.from === "header"
    );
    this.actionWaitMs = Math.min(5_000, Math.max(0, options.actionWaitMs ?? ACTION_WAIT_MS));
    this.eventualConsistencyMs = Math.min(
      5_000,
      Math.max(100, options.eventualConsistencyMs ?? 5_000),
    );
    this.isIgnoredRoute = options.isIgnoredRoute ?? null;
    this.isolated = options.isolated === true;
    this.browserKey = options.browserKey ?? null;
    this.launchTimeoutMs = Math.min(20_000, Math.max(50, options.launchTimeoutMs ?? 20_000));
    this.signal = options.signal ?? null;
    if (this.browserKey !== null) {
      assert(BROWSER_KEY_PATTERN.test(this.browserKey), "browser key must be valid");
    }
    assert(Object.keys(this.symbolExtractors).length <= 128, "symbol extractors bounded");
    assert(this.faults.length <= 16, "browser fault rules must stay bounded");
    for (const rule of this.faults) {
      assert(!this.faultRemaining.has(rule.id), "browser fault rule ids must be unique");
      this.faultRemaining.set(rule.id, rule.count);
    }
    this.onLog = options.onLog;
    this.descriptor = createBrowserDescriptor(this.engine, chromiumStatus().version);
    assert(this.descriptor.metadata["engine"] === this.engine, "driver engine must match option");
  }

  private isCancelled(): boolean {
    return this.cancelled || this.signal?.aborted === true;
  }

  private async launchIsolatedBrowser(): Promise<Browser> {
    assert(this.isolated, "isolated browser launch requires isolated driver");
    assert(this.ownedBrowser === null, "isolated browser can only launch once");
    if (this.browserKey !== null) {
      return acquireDedicatedBrowser(this.browserKey, this.engine, this.engineFactory);
    }
    if (this.engineFactory !== undefined) {
      const browser = await this.engineFactory(this.engine);
      this.ownedBrowser = browser;
      return browser;
    }
    await requireEngineInstalled(this.engine);
    const browser = await PLAYWRIGHT_BROWSERS[this.engine].launch({
      headless: true,
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
    });
    this.ownedBrowser = browser;
    return browser;
  }

  private assertDeadlineOpen(label: string): void {
    assert(label.length > 0, "deadline operation needs a label");
    if (this.activeDeadline === null) {
      return;
    }
    if (this.activeDeadline.sliceMs(1, 1) <= 0) {
      throw new Error(`${label} deadline reached`);
    }
  }

  private boundedTimeoutMs(nominalMs: number): number {
    assert(Number.isFinite(nominalMs) && nominalMs > 0, "timeout must be positive");
    if (this.activeDeadline === null) {
      return Math.trunc(nominalMs);
    }
    const remaining = this.activeDeadline.sliceMs(nominalMs, 1);
    if (remaining <= 0) {
      throw new Error("operation deadline reached");
    }
    return Math.max(1, Math.min(Math.trunc(nominalMs), remaining));
  }

  async cancel(): Promise<void> {
    assert(this.lifecycle.current.length > 0, "cancel needs lifecycle state");
    this.cancelled = true;
    if (this.abortListener !== null && this.signal !== null) {
      this.signal.removeEventListener("abort", this.abortListener);
      this.abortListener = null;
    }
    const context = this.context;
    const browser = this.ownedBrowser;
    this.context = null;
    this.page = null;
    this.ownedBrowser = null;
    if (context !== null) {
      try {
        await Promise.race([
          context.close(),
          new Promise<void>((resolve) => setTimeout(resolve, 1_000)),
        ]);
      } catch {
        void context;
      }
    }
    if (browser !== null) {
      try {
        await Promise.race([
          browser.close(),
          new Promise<void>((resolve) => setTimeout(resolve, 1_000)),
        ]);
      } catch {
        void browser;
      }
    }
    if (this.tempVideoDir !== null) {
      rmSync(this.tempVideoDir, { recursive: true, force: true });
      this.tempVideoDir = null;
    }
  }

  lifecycleState(): DriverLifecycleState {
    assert(this.lifecycle !== null && typeof this.lifecycle.current === "string",
      "browser lifecycle state must exist");
    assert(this.lifecycle.current.length > 0, "browser lifecycle state must be named");
    return this.lifecycle.current;
  }

  async launch(deadline?: DeadlineView): Promise<BrowserSnapshot> {
    assert(this.lifecycle.current === "created", "browser driver can launch only once");
    assert(this.descriptor.kind === "browser", "browser driver descriptor must be browser kind");
    this.activeDeadline = deadline ?? null;
    this.assertDeadlineOpen("browser launch");
    if (this.isCancelled()) {
      throw new Error("browser launch cancelled");
    }
    if (this.signal !== null) {
      this.abortListener = () => {
        this.cancelled = true;
        void this.cancel();
      };
      this.signal.addEventListener("abort", this.abortListener, { once: true });
    }
    mkdirSync(join(this.artifactsDir, "steps"), { recursive: true });
    const launchPromise = this.isolated
      ? this.launchIsolatedBrowser()
      : acquireSharedBrowser(this.engine, this.engineFactory);
    const launchTimeoutMs = deadline === undefined
      ? this.launchTimeoutMs
      : Math.min(this.launchTimeoutMs, deadline.remainingMs());
    if (launchTimeoutMs <= 0) throw new Error("browser launch deadline reached");
    let launchTimer: ReturnType<typeof setTimeout> | null = null;
    let launchTimedOut = false;
    const guardedLaunch = launchPromise.then((late) => {
      if (launchTimedOut) {
        if (this.ownedBrowser === late) this.ownedBrowser = null;
        void late.close().catch(() => undefined);
        if (this.browserKey !== null) {
          void releaseDedicatedBrowser(this.browserKey).catch(() => undefined);
        }
        throw new Error("browser launch cancelled after timeout");
      }
      return late;
    });
    let browser: Browser;
    try {
      browser = await Promise.race([
        guardedLaunch,
        new Promise<never>((_, reject) => {
          launchTimer = setTimeout(() => {
            launchTimedOut = true;
            reject(new Error("browser launch deadline reached"));
          }, launchTimeoutMs);
        }),
      ]);
    } finally {
      if (launchTimer !== null) clearTimeout(launchTimer);
    }
    if (this.isCancelled()) {
      if (this.ownedBrowser === browser) {
        this.ownedBrowser = null;
        await browser.close().catch(() => undefined);
      }
      throw new Error("browser launch cancelled");
    }
    if (this.recording === "full") {
      this.tempVideoDir = mkdtempSync(join(tmpdir(), "replay-agent-video-"));
      this.context = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        recordVideo: { dir: this.tempVideoDir, size: { width: 1440, height: 900 } },
      });
      await this.context.tracing.start({ screenshots: true, snapshots: true });
      this.tracingStarted = true;
    } else {
      this.context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    }
    await this.context.addInitScript({ content: CURSOR_OVERLAY_SCRIPT });
    this.page = await this.context.newPage();
    this.page.setDefaultTimeout(CLICK_TIMEOUT_MS);
    this.attachListeners(this.page);
    await this.context.route("**/*", (route) => this.handleRoute(route));
    if (this.isCancelled()) {
      throw new Error("browser launch cancelled");
    }
    await this.page.goto(this.targetUrl, {
      waitUntil: "domcontentloaded",
      timeout: this.boundedTimeoutMs(NAV_TIMEOUT_MS),
    });
    await this.settleAfterAction(this.page);
    const snapshot = await this.captureSnapshot();
    await this.screenshotFile("steps/0000.png");
    this.lifecycle.activate();
    return snapshot;
  }

  async login(spec: RoleLoginSpec, credentials: RoleCredentials): Promise<AuthObservation> {
    assert(this.lifecycle.current === "active", "browser must be active before role login");
    assert(credentials.username.length > 0, "role login needs a username");
    assert(credentials.password.length > 0, "role login needs a password");
    this.assertDeadlineOpen("role login");
    if (this.isCancelled()) {
      return {
        ok: false, summary: "Role login cancelled", error: "browser cancelled",
        screenshot: null, snapshot: null,
      };
    }
    const page = this.requirePage();
    const resolved = new URL(spec.path, this.targetUrl);
    if (resolved.origin !== this.origin) {
      return {
        ok: false,
        summary: "Role login blocked",
        error: "login path escapes target origin",
        screenshot: null,
        snapshot: null,
      };
    }
    let screenshot: string | null = null;
    try {
      await page.goto(resolved.toString(), {
        waitUntil: "domcontentloaded",
        timeout: this.boundedTimeoutMs(NAV_TIMEOUT_MS),
      });
      await this.settleAfterAction(page);
      await page.locator(spec.usernameSelector).first().fill(credentials.username, {
        timeout: this.boundedTimeoutMs(CLICK_TIMEOUT_MS),
      });
      await page.locator(spec.passwordSelector).first().fill(credentials.password, {
        timeout: this.boundedTimeoutMs(CLICK_TIMEOUT_MS),
      });
      await page.locator(spec.submitSelector).first().click({
        timeout: this.boundedTimeoutMs(CLICK_TIMEOUT_MS),
      });
      await this.settleAfterAction(page);
      screenshot = await this.screenshotFile("steps/role-login.png");
      const finalUrl = new URL(page.url());
      if (finalUrl.origin !== this.origin) {
        throw new Error("role login navigated off target origin");
      }
      if (spec.successPath !== null && !finalUrl.pathname.startsWith(spec.successPath)) {
        return {
          ok: false,
          summary: "Role login did not reach success path",
          error: `expected path ${spec.successPath}`,
          screenshot,
          snapshot: await this.trySnapshot(),
        };
      }
      const snapshot = await this.captureSnapshot();
      assert(snapshot.url.length > 0, "post-login snapshot needs a URL");
      assert(screenshot === null || screenshot.startsWith("steps/"), "login screenshot bounded");
      return {
        ok: true,
        summary: "Role login reached success state",
        error: null,
        screenshot,
        snapshot,
      };
    } catch (error) {
      return {
        ok: false,
        summary: "Role login failed",
        error: sanitizeLoginError(error, credentials),
        screenshot,
        snapshot: await this.trySnapshot(),
      };
    }
  }

  private matchFault(pathname: string, method: string): FaultRule | null {
    assert(pathname.startsWith("/"), "fault path must be absolute");
    assert(Array.isArray(this.faults), "fault list must exist");
    if (this.faults.length === 0) return null;
    assert(typeof method === "string" && method.length > 0, "fault method must be text");
    for (const rule of this.faults) {
      const remaining = this.faultRemaining.get(rule.id) ?? 0;
      if (remaining <= 0) {
        continue;
      }
      if (rule.method !== undefined && rule.method !== null && rule.method !== method) {
        continue;
      }
      const matched = rule.match.endsWith("*")
        ? pathname.startsWith(rule.match.slice(0, -1))
        : pathname === rule.match;
      if (matched) {
        return rule;
      }
    }
    return null;
  }

  private async handleRoute(route: {
    request(): { url(): string; method(): string };
    continue(): Promise<void>;
    abort(errorCode?: string): Promise<void>;
    fulfill(options: { status?: number; contentType?: string; body?: string }): Promise<void>;
  }): Promise<void> {
    assert(route !== null && typeof route.request === "function", "route handler needs route");
    assert(typeof route.abort === "function", "route handler needs abort control");
    const raw = route.request().url();
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      return route.abort("blockedbyclient");
    }
    const localProtocol =
      parsed.protocol === "data:" || parsed.protocol === "blob:" || parsed.protocol === "about:";
    if (localProtocol) {
      return route.continue();
    }
    if (parsed.origin !== this.origin) {
      this.blockedRequests += 1;
      this.emitLog("blocked", { origin: parsed.origin, path: parsed.pathname.slice(0, 200) });
      return route.abort("blockedbyclient");
    }
    const rule = this.matchFault(parsed.pathname, route.request().method().toUpperCase());
    if (rule !== null) {
      const remaining = this.faultRemaining.get(rule.id) ?? 0;
      assert(remaining > 0, "matched fault rule must have remaining count");
      this.faultRemaining.set(rule.id, remaining - 1);
      this.emitLog("fault", {
        ruleId: rule.id,
        action: rule.action,
        path: parsed.pathname.slice(0, 200),
        remaining: remaining - 1,
      });
      if (rule.action === "abort") {
        await route.abort("failed");
        return;
      }
      if (rule.action === "status") {
        await route.fulfill({
          status: rule.status,
          contentType: "text/plain",
          body: "Replay injected fault",
        });
        return;
      }
      await new Promise((resolveDelay) => setTimeout(resolveDelay, rule.delayMs));
    }
    return route.continue();
  }

  private emitLog(channel: BrowserLogChannel, data: Record<string, unknown>): void {
    assert(channel.length > 0, "browser log channel must not be empty");
    assert(data !== null && typeof data === "object", "browser log data must be an object");
    try {
      this.onLog({ channel, data });
    } catch {
      return;
    }
  }

  private attachListeners(page: Page): void {
    assert(page !== null && typeof page.on === "function", "listener attachment needs a page");
    assert(this.lifecycle.current.length > 0, "listener attachment needs lifecycle state");
    page.on("console", (message) => {
      const level = message.type();
      const text = message.text();
      if (level === "error" && !isBrowserResourceLoadError(text)) {
        this.consoleErrors += 1;
        this.remember(this.consoleErrorDetails, truncate(text, 400));
      }
      if (level === "error" || level === "warning") {
        this.emitLog("console", {
          level,
          text: truncate(text, 800),
          location: truncate(message.location().url, 200),
        });
      }
    });
    page.on("pageerror", (error) => {
      this.consoleErrors += 1;
      this.remember(this.pageErrorDetails, truncate(error.message, 400));
      this.emitLog("pageerror", { message: truncate(error.message, 800) });
    });
    page.on("requestfailed", (request) => {
      const type = request.resourceType();
      if (type === "fetch" || type === "xhr" || type === "document") {
        const failure = truncate(request.failure()?.errorText ?? "failed", 200);
        if (request.url().startsWith(this.origin)) {
          const detail = `${request.method()} ${request.url()} ${failure}`;
          this.remember(this.requestFailureDetails, detail);
        }
        this.emitLog("network", {
          event: "requestfailed",
          method: request.method(),
          url: truncate(request.url(), 400),
          resourceType: type,
          failure,
        });
      }
    });
    page.on("response", (response) => this.logResponse(response));
  }

  private remember(target: string[], value: string): void {
    assert(target.length <= 50, "detector log must stay bounded");
    assert(value.length > 0, "detector detail must not be empty");
    if (target.length >= 50) {
      target.shift();
    }
    target.push(value);
  }

  private async captureResponse(response: Response): Promise<void> {
    assert(this.responseRecords.length <= 32, "response cache must be bounded");
    assert(response !== null && typeof response.url === "function", "capture needs response");
    try {
      const headers = await response.allHeaders();
      const contentType = headers["content-type"] ?? "";
      const declaredHeader = headers["content-length"];
      let declaredBytes = declaredHeader === undefined ? Number.NaN : Number(declaredHeader);
      try {
        const sizes = await response.request().sizes();
        if (sizes.responseBodySize > 0) declaredBytes = sizes.responseBodySize;
      } catch {
        void 0;
      }
      const canReadBody = Number.isFinite(declaredBytes) && declaredBytes >= 0 &&
        declaredBytes <= 500_000;
      let body = "";
      if (canReadBody && (contentType.includes("json") || contentType.includes("text"))) {
        let timer: ReturnType<typeof setTimeout> | null = null;
        const timeout = new Promise<string>((resolve) => {
          timer = setTimeout(() => resolve(""), 2_000);
        });
        try {
          const text = await Promise.race([response.text(), timeout]);
          body = truncateNetworkBody(text);
        } finally {
          if (timer !== null) clearTimeout(timer);
        }
      }
      const url = response.url();
      let path = "/";
      try {
        path = new URL(url).pathname;
      } catch {
        path = url.slice(0, 200);
      }
      pushResponseRecord(this.responseRecords, {
        url,
        path,
        status: response.status(),
        headers,
        body,
      });
    } catch {
      return;
    }
  }

  private logResponse(response: Response): void {
    assert(response !== null && typeof response.status === "function",
      "response log needs response");
    assert(Number.isInteger(response.status()), "response status must be an integer");
    const type = response.request().resourceType();
    assert(type.length > 0, "response resource type must exist");
    if (type !== "fetch" && type !== "xhr" && type !== "document") {
      return;
    }
    if (response.status() < 400 || response.status() >= 500) {
      try {
        const parsed = new URL(response.url());
        if (parsed.origin === this.origin) {
          const path = parsed.pathname.slice(0, 300);
          if (path.length > 0 && !this.networkPathRecords.includes(path)) {
            if (this.networkPathRecords.length >= 32) this.networkPathRecords.shift();
            this.networkPathRecords.push(path);
          }
        }
      } catch {
        void response;
      }
    }
    if (this.needsNetworkSymbols && this.pendingResponses.size < 8) {
      const capture = this.captureResponse(response).finally(() => {
        this.pendingResponses.delete(capture);
      });
      this.pendingResponses.add(capture);
    }
    if (response.status() >= 500) {
      this.remember(
        this.httpErrorDetails,
        `${response.request().method()} ${response.url()} ${response.status()}`,
      );
    }
    if (response.status() >= 400 && response.status() < 500) {
      this.remember(
        this.http4xxDetails,
        `${response.request().method()} ${response.url()} ${response.status()}`,
      );
    }
    if (response.status() >= 400) {
      this.emitLog("network", {
        event: "response",
        method: response.request().method(),
        url: truncate(response.url(), 400),
        resourceType: type,
        status: response.status(),
      });
    }
  }

  private requirePage(): Page {
    assert(this.page !== null, "browser page is not ready");
    assert(this.lifecycle.current.length > 0, "browser page requires lifecycle state");
    return this.page;
  }

  private async pageIsClosed(): Promise<boolean> {
    assert(this.lifecycle.current.length > 0, "page closed check needs lifecycle state");
    assert(this.targetUrl.length > 0, "page closed check needs target URL");
    try {
      return this.requirePage().isClosed();
    } catch {
      return true;
    }
  }

  private async awaitPendingResponses(): Promise<void> {
    assert(this.pendingResponses.size <= 8, "pending response captures must stay bounded");
    if (this.pendingResponses.size === 0) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(() => resolve(), 1_000);
    });
    try {
      await Promise.race([Promise.allSettled([...this.pendingResponses]), timeout]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  private async captureSnapshot(): Promise<BrowserSnapshot> {
    if (await this.pageIsClosed()) {
      return { url: this.targetUrl, title: "", elements: [], text: "" };
    }
    const raw = await this.requirePage().evaluate(SNAPSHOT_SCRIPT);
    const snapshot = raw as BrowserSnapshot;
    assert(
      (snapshot.layout?.length ?? 0) <= MAX_LAYOUT_WARNINGS,
      "snapshot layout warnings bounded",
    );
    if (this.lastStability === "settled") {
      this.layoutIssueDetails = [...(snapshot.layout ?? [])];
    } else {
      this.layoutIssueDetails = [];
    }
    this.lastRefs = new Map();
    for (const element of snapshot.elements) {
      this.lastRefs.set(element.ref, element);
    }
    const extractorCount = Object.keys(this.symbolExtractors).length;
    if (extractorCount > 0) await this.awaitPendingResponses();
    const symbols = extractorCount === 0
      ? {}
      : await extractBrowserSymbols(
        this.requirePage(),
        this.symbolExtractors,
        this.responseRecords,
      );
    assert(extractorCount <= 128, "snapshot extractor count bounded");
    const bounded = { ...boundSnapshotSymbols(symbols) };
    for (const [name, value] of Object.entries(genericSnapshotSymbols(snapshot))) {
      if (Object.keys(bounded).length >= 128) break;
      if (!Object.hasOwn(bounded, name)) bounded[name] = value;
    }
    const boundedSymbols = boundSnapshotSymbols(bounded);
    assert(Object.keys(boundedSymbols).length <= 128, "snapshot symbol count bounded");
    assert(JSON.stringify(boundedSymbols).length <= 200_000, "snapshot symbols bounded");
    const gatedLayout = this.lastStability === "settled" ? snapshot.layout : [];
    return { ...snapshot, symbols: boundedSymbols, ...(gatedLayout === undefined ? {} : { layout: gatedLayout }) };
  }

  private async trySnapshot(): Promise<BrowserSnapshot | null> {
    assert(this.lifecycle.current.length > 0, "snapshot attempt needs lifecycle state");
    assert(this.artifactsDir.length > 0, "snapshot attempt needs artifacts dir");
    try {
      return await this.captureSnapshot();
    } catch {
      return null;
    }
  }

  private async screenshotFile(relative: string): Promise<string | null> {
    assert(relative.startsWith("steps/"), "screenshots must live under steps/");
    assert(relative.length <= 200, "screenshot path must be bounded");
    assert(this.artifactsDir.length > 0, "screenshot needs artifacts dir");
    try {
      if (await this.pageIsClosed()) {
        return null;
      }
      const full = join(this.artifactsDir, relative);
      mkdirSync(join(this.artifactsDir, "steps"), { recursive: true });
      await this.requirePage().screenshot({ path: full, fullPage: false });
      return existsSync(full) ? relative : null;
    } catch {
      return null;
    }
  }

  private async outcome(
    stepSeq: number,
    summary: string,
    ok: boolean,
    error: string | null,
    startedAt: number,
  ): Promise<BrowserToolOutcome> {
    assert(Number.isInteger(stepSeq) && stepSeq >= 0, "outcome step sequence must be valid");
    assert(typeof summary === "string" && typeof ok === "boolean", "outcome fields valid");
    const snapshot = await this.trySnapshot();
    const screenshot = await this.screenshotFile(`steps/${String(stepSeq).padStart(4, "0")}.png`);
    if (this.lastStability === "never_settled" && snapshot !== null) {
      this.remember(
        this.stuckLoadingDetails,
        `${snapshot.url.slice(0, 200)}: page never settled`,
      );
    }
    const baseText = snapshot === null ? "(snapshot failed)" : formatSnapshot(snapshot);
    const text = error === null ? baseText : `${baseText}\n\nERROR: ${error}`;
    return {
      ok,
      summary: truncate(summary, 240),
      error,
      text,
      screenshot,
      snapshot,
      stability: this.lastStability,
      durationMs: Math.round(performance.now() - startedAt),
    };
  }

  private async pointToLocator(page: Page, locator: Locator): Promise<void> {
    assert(!page.isClosed(), "cursor target page must be open");
    assert(locator !== null && typeof locator.boundingBox === "function", "locator must exist");
    try {
      const box = await locator.boundingBox({ timeout: 1_000 });
      if (box !== null) {
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 4 });
        await page.waitForTimeout(120);
      }
    } catch {
      return;
    }
  }

  private async pointTo(page: Page, ref: string): Promise<Locator> {
    assert(ref.length > 0, "cursor target needs a ref");
    assert(!page.isClosed(), "cursor target page must be open");
    const locator = page.locator(`[data-replay-ref="${ref}"]`).first();
    await this.pointToLocator(page, locator);
    return locator;
  }

  private semanticLocators(page: Page, role: string, label: string): Locator[] {
    assert(role.length > 0 && label.length > 0, "semantic locator needs role and label");
    const locators: Locator[] = [];
    try {
      locators.push(page.getByRole(role as never, { name: label, exact: true }).first());
    } catch {
      void 0;
    }
    try {
      locators.push(page.getByLabel(label, { exact: false }).first());
      locators.push(page.getByPlaceholder(label, { exact: false }).first());
    } catch {
      void 0;
    }
    assert(locators.length <= 3, "semantic locator candidates must stay bounded");
    return locators;
  }

  private refMatches(
    ref: string,
    role: string | null,
    label: string | null,
  ): boolean {
    assert(ref.length > 0, "ref identity check needs a ref");
    const element = this.lastRefs.get(ref);
    if (element === undefined) {
      return false;
    }
    if (role !== null && element.role !== role) {
      return false;
    }
    if (label !== null && element.label !== label) {
      return false;
    }
    return true;
  }

  private async resolveTarget(
    page: Page,
    args: Record<string, unknown>,
  ): Promise<ResolvedTarget> {
    assert(page !== null && !page.isClosed(), "target resolution needs an open page");
    assert(args !== null && typeof args === "object", "target resolution needs args");
    const ref = this.readRef(args);
    const role = this.optionalStringArg(args, "targetRole", 40);
    const label = this.optionalStringArg(args, "targetLabel", 160);
    if (this.refMatches(ref, role, label)) {
      const locator = await this.pointTo(page, ref);
      return { locator, ref };
    }
    if (role !== null && label !== null) {
      for (const candidate of this.semanticLocators(page, role, label)) {
        try {
          await candidate.waitFor({ state: "visible", timeout: SEMANTIC_WAIT_MS });
          await this.pointToLocator(page, candidate);
          return { locator: candidate, ref };
        } catch {
          continue;
        }
      }
    }
    const locator = await this.pointTo(page, ref);
    return { locator, ref };
  }

  private optionalStringArg(
    args: Record<string, unknown>,
    key: string,
    max: number,
  ): string | null {
    const value = args[key];
    if (value === undefined) return null;
    assert(typeof value === "string" && value.length <= max, "optional arg must be bounded string");
    return value.length > 0 ? value : null;
  }

  private async pageHasLoadingIndicator(page: Page): Promise<boolean> {
    assert(page !== null && !page.isClosed(), "loading check needs an open page");
    try {
      const loading = await page.evaluate(() => {
        const text = (document.body?.innerText || "").trim();
        if (/^(?:loading|please wait)(?:[.!\u2026]*)$/i.test(text)) return true;
        return document.querySelector(
          '[role="progressbar"], [aria-busy="true"], [aria-label*="Loading" i]',
        ) !== null;
      });
      return loading === true;
    } catch {
      return false;
    }
  }

  private async pageContentSignature(page: Page): Promise<string> {
    assert(page !== null && !page.isClosed(), "content signature needs open page");
    try {
      return await page.evaluate(() => {
        const text = document.body?.innerText ?? "";
        return `${location.pathname}|${text.length}|${text.slice(0, 200)}`;
      });
    } catch {
      return "";
    }
  }

  private async settleAfterAction(page: Page): Promise<void> {
    assert(page !== null && !page.isClosed(), "settle needs an open page");
    assert(this.eventualConsistencyMs >= 100, "eventual consistency bound must be valid");
    const startedAt = performance.now();
    const settleDeadline = startedAt + this.boundedTimeoutMs(this.eventualConsistencyMs);
    try {
      await page.waitForLoadState("domcontentloaded", {
        timeout: this.boundedTimeoutMs(this.eventualConsistencyMs),
      });
    } catch {
      void 0;
    }
    await this.awaitPendingResponses();
    let quietChecks = 0;
    let loadingObserved = false;
    let changedObserved = false;
    let lastSignature = "";
    for (let attempt = 0; attempt < 40; attempt += 1) {
      this.assertDeadlineOpen("page settle");
      const loading = await this.pageHasLoadingIndicator(page);
      const signature = await this.pageContentSignature(page);
      loadingObserved = loadingObserved || loading;
      if (loading || signature.length === 0) {
        quietChecks = 0;
      } else if (lastSignature.length === 0 || signature !== lastSignature) {
        changedObserved = changedObserved || lastSignature.length > 0;
        quietChecks = 0;
      } else {
        quietChecks += 1;
        if (quietChecks >= 2) {
          this.lastStability = "settled";
          await page.waitForTimeout(Math.min(this.actionWaitMs, 250));
          return;
        }
      }
      lastSignature = signature;
      if (performance.now() >= settleDeadline) break;
      await page.waitForTimeout(Math.min(150, Math.max(50, this.actionWaitMs)));
    }
    this.lastStability = loadingObserved || changedObserved || lastSignature.length === 0
      ? "never_settled"
      : "loading";
  }

  private routeForUrl(url: string): string | null {
    assert(url.length > 0, "route URL must not be empty");
    try {
      const parsed = new URL(url, this.targetUrl);
      return `${parsed.pathname}${parsed.search}`;
    } catch {
      return null;
    }
  }

  private assertRouteAllowed(url: string): void {
    assert(url.length > 0, "route check needs URL");
    if (this.isIgnoredRoute === null) return;
    const route = this.routeForUrl(url);
    if (route !== null && this.isIgnoredRoute(route)) {
      throw new Error(`route ${route.slice(0, 200)} is ignored by profile`);
    }
  }

  private async restoreIfIgnored(page: Page, forward: boolean): Promise<boolean> {
    assert(page !== null && typeof forward === "boolean", "restore ignored route needs inputs");
    assert(this.targetUrl.length > 0, "restore ignored route needs target URL");
    if (this.isIgnoredRoute === null) return false;
    const route = this.routeForUrl(page.url());
    if (route === null || !this.isIgnoredRoute(route)) return false;
    try {
      if (forward) {
        await page.goForward({ waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS });
      } else {
        await page.goBack({
          waitUntil: "domcontentloaded",
          timeout: this.boundedTimeoutMs(NAV_TIMEOUT_MS),
        });
      }
    } catch {
      void 0;
    }
    throw new Error(`route ${route.slice(0, 200)} is ignored by profile`);
  }

  private async clickTarget(page: Page, target: ResolvedTarget): Promise<string> {
    assert(target.ref.length > 0, "click target needs ref");
    const href = await target.locator.getAttribute("href", { timeout: 1_000 }).catch(() => null);
    if (typeof href === "string" && href.length > 0) {
      const resolved = new URL(href, page.url());
      if (resolved.origin === this.origin) this.assertRouteAllowed(resolved.toString());
    }
    const element = this.lastRefs.get(target.ref);
    const label = element ? ` (${element.role} "${element.label}")` : "";
    await target.locator.click({ timeout: this.boundedTimeoutMs(CLICK_TIMEOUT_MS) });
    await this.settleAfterAction(page);
    await this.restoreIfIgnored(page, false);
    return `Clicked [${target.ref}]${label}`;
  }

  private async navigateTarget(page: Page, args: Record<string, unknown>): Promise<string> {
    assert(page !== null, "navigate needs page");
    const raw = this.readStringArg(args, "url", 2_000);
    const resolved = new URL(raw, this.targetUrl);
    if (resolved.origin !== this.origin) {
      throw new Error("navigate is limited to the target origin");
    }
    this.assertRouteAllowed(resolved.toString());
    await page.goto(resolved.toString(), {
      waitUntil: "domcontentloaded",
      timeout: this.boundedTimeoutMs(NAV_TIMEOUT_MS),
    });
    await this.settleAfterAction(page);
    return `Navigated to ${resolved.toString()}`;
  }

  private async perform(name: string, args: Record<string, unknown>): Promise<string> {
    assert(name.length > 0 && name.length <= 40, "browser action needs a bounded name");
    assert(args !== null && typeof args === "object", "browser action needs args");
    const page = this.requirePage();
    if (name === "snapshot") {
      await this.settleAfterAction(page);
      return "Captured page snapshot";
    }
    if (name === "click") {
      return this.clickTarget(page, await this.resolveTarget(page, args));
    }
    if (name === "type") {
      const text = this.readTextArg(args, "text", 2_000);
      const target = await this.resolveTarget(page, args);
      const element = this.lastRefs.get(target.ref);
      const label = element ? ` (${element.role} "${element.label}")` : "";
      await target.locator.fill(text, { timeout: this.boundedTimeoutMs(CLICK_TIMEOUT_MS) });
      await this.settleAfterAction(page);
      await this.restoreIfIgnored(page, false);
      return `Typed into [${target.ref}]${label}: ${truncate(text, 80)}`;
    }
    if (name === "press") {
      const key = this.readStringArg(args, "key", 40);
      if (!KEY_PATTERN.test(key)) throw new Error(`unsupported key "${key}"`);
      await page.keyboard.press(key);
      await this.settleAfterAction(page);
      await this.restoreIfIgnored(page, false);
      return `Pressed ${key}`;
    }
    if (name === "navigate") return this.navigateTarget(page, args);
    if (name === "scroll") return this.scrollPage(page, args);
    if (name === "resize") return this.resizePage(page, args);
    if (name === "back") {
      await page.goBack({
        waitUntil: "domcontentloaded",
        timeout: this.boundedTimeoutMs(NAV_TIMEOUT_MS),
      });
      await this.settleAfterAction(page);
      await this.restoreIfIgnored(page, true);
      return "Navigated back";
    }
    if (name === "reload") {
      await page.reload({
        waitUntil: "domcontentloaded",
        timeout: this.boundedTimeoutMs(NAV_TIMEOUT_MS),
      });
      await this.settleAfterAction(page);
      await this.restoreIfIgnored(page, false);
      return "Reloaded page";
    }
    throw new Error(`unknown tool "${name}"`);
  }

  private async scrollPage(page: Page, args: Record<string, unknown>): Promise<string> {
    assert(page !== null, "scroll needs page");
    const direction = this.readStringArg(args, "direction", 16);
    const amountRaw = args["amount"];
    const amount = typeof amountRaw === "number" && Number.isFinite(amountRaw)
      ? Math.max(50, Math.min(MAX_SCROLL_PX, Math.round(amountRaw)))
      : 600;
    const delta = this.scrollDelta(direction, amount);
    await page.mouse.wheel(delta.x, delta.y);
    await this.settleAfterAction(page);
    return `Scrolled ${direction} by ${amount}px`;
  }

  private async resizePage(page: Page, args: Record<string, unknown>): Promise<string> {
    assert(page !== null, "resize needs page");
    const width = this.readViewportArg(args, "width", VIEWPORT_WIDTH_MIN, VIEWPORT_WIDTH_MAX);
    const height = this.readViewportArg(args, "height", VIEWPORT_HEIGHT_MIN, VIEWPORT_HEIGHT_MAX);
    await page.setViewportSize({ width, height });
    await this.settleAfterAction(page);
    return `Resized viewport to ${width}x${height}`;
  }

  private scrollDelta(direction: string, amount: number): { x: number; y: number } {
    assert(Number.isFinite(amount) && amount >= 0, "scroll amount must be finite");
    assert(direction.length > 0, "scroll direction must be named");
    if (direction === "up") {
      return { x: 0, y: -amount };
    }
    if (direction === "down") {
      return { x: 0, y: amount };
    }
    if (direction === "left") {
      return { x: -amount, y: 0 };
    }
    if (direction === "right") {
      return { x: amount, y: 0 };
    }
    if (direction === "top") {
      return { x: 0, y: -MAX_SCROLL_PX };
    }
    if (direction === "bottom") {
      return { x: 0, y: MAX_SCROLL_PX };
    }
    throw new Error("scroll direction must be up, down, left, right, top or bottom");
  }

  private readRef(args: Record<string, unknown>): string {
    assert(args !== null && typeof args === "object", "ref arguments must be an object");
    assert(args["ref"] !== undefined, "ref argument must be present");
    const ref = this.readStringArg(args, "ref", 8);
    if (!REF_PATTERN.test(ref)) {
      throw new Error("ref must look like e1");
    }
    return ref;
  }

  private readViewportArg(
    args: Record<string, unknown>,
    key: string,
    min: number,
    max: number,
  ): number {
    assert(min > 0 && min < max, "viewport bounds must be ordered");
    const value = args[key];
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
      throw new Error(`${key} must be an integer in [${min}, ${max}]`);
    }
    assert(value >= min && value <= max, "viewport argument must stay bounded");
    return value;
  }

  private readStringArg(args: Record<string, unknown>, key: string, max: number): string {
    assert(key.length > 0, "argument key must not be empty");
    assert(Number.isInteger(max) && max > 0, "argument max must be positive");
    const value = args[key];
    if (typeof value !== "string" || value.length === 0 || value.length > max) {
      throw new Error(`argument ${key} must be a non-empty string up to ${max} chars`);
    }
    return value;
  }

  private readTextArg(args: Record<string, unknown>, key: string, max: number): string {
    assert(key.length > 0, "text argument key must not be empty");
    assert(Number.isInteger(max) && max > 0, "text argument max must be positive");
    const value = args[key];
    if (typeof value !== "string" || value.length > max) {
      throw new Error(`argument ${key} must be a string up to ${max} chars`);
    }
    return value;
  }

  async execute(
    name: string,
    args: Record<string, unknown>,
    stepSeq: number,
    deadline?: DeadlineView,
  ): Promise<BrowserToolOutcome> {
    assert(BROWSER_ACTIONS.includes(name as (typeof BROWSER_ACTIONS)[number]), "browser action");
    assertBrowserAction(name);
    assert(stepSeq >= 0, "step sequence must be non-negative");
    assert(this.lifecycle.current !== "created", "browser driver must be launched before execute");
    this.lifecycle.assertActive();
    this.activeDeadline = deadline ?? this.activeDeadline;
    const startedAt = performance.now();
    let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
    if (this.activeDeadline !== null) {
      const remaining = this.activeDeadline.remainingMs();
      if (remaining > 0) {
        deadlineTimer = setTimeout(() => {
          void this.cancel();
        }, remaining);
      }
    }
    try {
      this.assertDeadlineOpen(`browser ${name}`);
      const summary = await this.perform(name, args);
      return this.outcome(stepSeq, summary, true, null, startedAt);
    } catch (error) {
      const reason = errorMessage(error);
      assert(reason.length <= 500, "error message must stay bounded");
      assert(reason.length > 0, "error message must not be empty");
      return this.outcome(stepSeq, `Tool ${name} failed`, false, reason, startedAt);
    } finally {
      if (deadlineTimer !== null) clearTimeout(deadlineTimer);
    }
  }

  async close(): Promise<BrowserArtifacts> {
    if (this.abortListener !== null && this.signal !== null) {
      this.signal.removeEventListener("abort", this.abortListener);
      this.abortListener = null;
    }
    if (!this.lifecycle.close()) {
      assert(this.closedArtifacts !== null, "closed browser must retain artifacts");
      assert(this.closedArtifacts.video === null || this.closedArtifacts.video.length > 0, "video");
      return this.closedArtifacts;
    }
    const artifacts: { video: string | null; trace: string | null } = { video: null, trace: null };
    if (this.context !== null) {
      if (this.tracingStarted) {
        const tracePath = join(this.artifactsDir, "trace.zip");
        try {
          await this.context.tracing.stop({ path: tracePath });
          if (existsSync(tracePath)) {
            artifacts.trace = "trace.zip";
          }
        } catch {
          artifacts.trace = null;
        }
        this.tracingStarted = false;
      }
      const video = this.page?.video() ?? null;
      try {
        await this.context.close();
      } catch {
        this.context = null;
      }
      this.context = null;
      if (video !== null) {
        try {
          const videoPath = await video.path();
          const target = join(this.artifactsDir, "video.webm");
          copyFileSync(videoPath, target);
          artifacts.video = existsSync(target) ? "video.webm" : null;
        } catch {
          artifacts.video = null;
        }
      }
    }
    this.page = null;
    if (this.ownedBrowser !== null) {
      try {
        await this.ownedBrowser.close();
      } catch {
        void this.ownedBrowser;
      }
      this.ownedBrowser = null;
    }
    if (this.tempVideoDir !== null) {
      rmSync(this.tempVideoDir, { recursive: true, force: true });
      this.tempVideoDir = null;
    }
    assert(artifacts.video === null || artifacts.video.endsWith(".webm"), "video artifact path");
    assert(this.lifecycle.current === "closed", "closed lifecycle must reach closed state");
    this.closedArtifacts = { video: artifacts.video, trace: artifacts.trace };
    return artifacts;
  }

  networkPaths(): readonly string[] {
    assert(this.networkPathRecords.length <= 32, "network path cache bounded");
    const paths = this.networkPathRecords.slice(0, 16);
    assert(paths.length <= 16, "network paths bounded");
    return paths;
  }

  blockedCount(): number {
    assert(this.blockedRequests >= 0, "blocked count must be non-negative");
    return this.blockedRequests;
  }

  errorCount(): number {
    assert(this.consoleErrors >= 0, "console error count must be non-negative");
    return this.consoleErrors;
  }

  detectors(): BrowserDetectors {
    assert(this.lifecycle.current.length > 0, "detector read needs lifecycle state");
    return {
      consoleErrors: [...this.consoleErrorDetails],
      pageErrors: [...this.pageErrorDetails],
      httpErrors: [...this.httpErrorDetails],
      http4xxErrors: [...this.http4xxDetails],
      requestFailures: [...this.requestFailureDetails],
      layoutIssues: [...this.layoutIssueDetails],
      stuckLoading: [...this.stuckLoadingDetails],
    };
  }

  async probeHttp(path: string): Promise<HttpOracleResponse | null> {
    assert(path.startsWith("/"), "HTTP probe path must be absolute");
    if (this.page === null || this.page.isClosed()) {
      return null;
    }
    let resolved: URL;
    try {
      resolved = new URL(path, this.targetUrl);
    } catch {
      return null;
    }
    if (resolved.origin !== this.origin) return null;
    try {
      const response = await this.page.request.get(resolved.toString(), { timeout: 5_000 });
      const body = (await response.text()).slice(0, 20_000);
      assert(body.length <= 20_000, "HTTP probe body must stay bounded");
      return { status: response.status(), body };
    } catch {
      return null;
    }
  }
}
