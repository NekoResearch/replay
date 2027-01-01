import type { Locator, Page } from "playwright-core";
import {
  VIEWPORT_HEIGHT_MAX,
  VIEWPORT_HEIGHT_MIN,
  VIEWPORT_WIDTH_MAX,
  VIEWPORT_WIDTH_MIN,
} from "../core/limits.ts";
import { assert } from "../manifest.ts";
import type { BrowserActionName } from "../verifier/contracts.ts";
import { resolveElement, type ElementTarget } from "./browser-elements.ts";

type Args = Readonly<Record<string, unknown>>;

export interface ActionHost {
  readonly targetUrl: string;
  readonly origin: string;
  readonly refMode: "snapshot" | "position";
  page(): Page;
  pages(): readonly Page[];
  selectPage(index: number): Promise<void>;
  setDialogReply(accept: boolean, text: string | null): void;
}

const NAVIGATION_TIMEOUT_MS = 20_000;
const WAIT_MS_MAX = 10_000;
const TEXT_CHARS_MAX = 10_000;
const MODIFIERS = ["Alt", "Control", "ControlOrMeta", "Meta", "Shift"] as const;
const KEY_PATTERN = new RegExp(
  `^(?:(?:${MODIFIERS.join("|")})\\+){0,3}(?:[ -~]|[A-Z][A-Za-z0-9]{1,14})$`,
);
const LOAD = { waitUntil: "domcontentloaded", timeout: NAVIGATION_TIMEOUT_MS } as const;

function textArg(args: Args, key: string, max = TEXT_CHARS_MAX): string {
  const value = args[key];
  if (typeof value !== "string" || value.length > max) {
    throw new Error(`${key} must be text of at most ${max} characters`);
  }
  assert(value.length <= max, "text argument must stay bounded");
  return value;
}

function integerArg(args: Args, key: string, min: number, max: number): number {
  assert(min <= max, "integer argument bounds must be ordered");
  const value = args[key];
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${key} must be an integer in [${min}, ${max}]`);
  }
  return value;
}

function nameOf(target: ElementTarget | null, args: Args): string {
  const role = target?.targetRole ?? args["targetRole"];
  const label = target?.targetLabel ?? args["targetLabel"];
  if (typeof role !== "string" || typeof label !== "string") return String(args["ref"] ?? "");
  assert(role.length > 0, "element name needs a role");
  return label.length === 0 ? role : `${role} "${label}"`;
}

async function click(locator: Locator, args: Args, name: string): Promise<string> {
  const button = args["button"] ?? "left";
  const count = args["count"] ?? 1;
  const modifier = args["modifier"];
  if (button !== "left" && button !== "right" && button !== "middle") {
    throw new Error("button must be left, right or middle");
  }
  if (count !== 1 && count !== 2) throw new Error("count must be 1 or 2");
  const modifiers = MODIFIERS.filter((item) => item === modifier);
  if (modifier !== undefined && modifiers.length === 0) throw new Error("unknown modifier");
  await locator.click({ button, clickCount: count, modifiers });
  const prefix = modifiers.length === 0 ? "" : `${modifiers[0]}+`;
  const verb = count === 2 ? "double-clicked" : button === "left" ? "clicked" : `${button}-clicked`;
  assert(verb.length > 0, "click summary needs a verb");
  return `${prefix}${verb} ${name}`;
}

async function type(host: ActionHost, locator: Locator, args: Args, name: string): Promise<string> {
  const text = textArg(args, "text");
  if (args["keystrokes"] === true) {
    await locator.click();
    await locator.pressSequentially(text.slice(0, 500), { delay: 20 });
  } else {
    await locator.fill(text);
  }
  if (args["submit"] === true) await host.page().keyboard.press("Enter");
  assert(text.length <= TEXT_CHARS_MAX, "typed text must stay bounded");
  const submitted = args["submit"] === true ? " and submitted" : "";
  return `typed "${text.slice(0, 120)}" into ${name}${submitted}`;
}

async function select(locator: Locator, args: Args, name: string): Promise<string> {
  const value = textArg(args, "value", 500);
  const byLabel = await locator.selectOption({ label: value }, { timeout: 2_000 }).catch(() => []);
  if (byLabel.length === 0) await locator.selectOption(value, { timeout: 2_000 });
  assert(name.length > 0, "a selected field needs a name");
  assert(value.length <= 500, "selected value must stay bounded");
  return `selected "${value}" in ${name}`;
}

async function upload(
  host: ActionHost,
  locator: Locator,
  args: Args,
  name: string,
): Promise<string> {
  const fileName = textArg(args, "fileName", 120);
  const content = Buffer.from(textArg(args, "fileContent"), "utf8");
  assert(content.byteLength <= TEXT_CHARS_MAX * 4, "uploaded file must stay bounded");
  if (!/^[\w. -]+$/.test(fileName)) throw new Error("fileName must be a plain file name");
  const mimeType = fileName.endsWith(".csv") ? "text/csv" : "text/plain";
  const files = { name: fileName, mimeType, buffer: content };
  const isInput = await locator.evaluate((node) => node instanceof HTMLInputElement &&
    node.type === "file");
  if (isInput) {
    await locator.setInputFiles(files);
  } else {
    const chooser = host.page().waitForEvent("filechooser", { timeout: 5_000 });
    const [picker] = await Promise.all([chooser, locator.click()]);
    await picker.setFiles(files);
  }
  return `uploaded ${fileName} through ${name}`;
}

async function elementAction(
  host: ActionHost,
  action: BrowserActionName,
  args: Args,
  target: ElementTarget | null,
): Promise<string> {
  const locator = await resolveElement(host.page(), args, host.refMode);
  const name = nameOf(target, args);
  assert(host.targetUrl.length > 0, "element action needs a host");
  if (action === "click") return click(locator, args, name);
  if (action === "type") return type(host, locator, args, name);
  if (action === "select") return select(locator, args, name);
  if (action === "upload") return upload(host, locator, args, name);
  if (action === "hover") {
    await locator.hover();
    return `hovered ${name}`;
  }
  assert(action === "drag", "element action must be declared");
  await locator.dragTo(await resolveElement(host.page(), args, host.refMode, "toRef"));
  return `dragged ${name} to ${String(args["toRef"])}`;
}

async function navigate(host: ActionHost, args: Args): Promise<string> {
  const url = new URL(textArg(args, "url", 2_000), host.targetUrl);
  if (url.origin !== host.origin) throw new Error("navigate is limited to the target origin");
  await host.page().goto(url.toString(), LOAD);
  assert(url.origin === host.origin, "navigation must stay on the target");
  return `opened ${url.pathname}${url.search}${url.hash}`;
}

async function scroll(host: ActionHost, args: Args): Promise<string> {
  const direction = textArg(args, "direction", 10);
  const page = host.page();
  if (direction === "top" || direction === "bottom") {
    await page.evaluate((toBottom) =>
      window.scrollTo(0, toBottom ? document.body.scrollHeight : 0), direction === "bottom");
    return `scrolled to the ${direction}`;
  }
  const step = typeof args["amount"] === "number" ? integerArg(args, "amount", 50, 5_000) : 600;
  const moves: Readonly<Record<string, readonly [number, number]>> = {
    up: [0, -step], down: [0, step], left: [-step, 0], right: [step, 0],
  };
  const move = moves[direction];
  if (move === undefined) throw new Error("direction must be up, down, left, right, top or bottom");
  assert(Math.abs(move[0]) + Math.abs(move[1]) === step, "scroll must move along one axis");
  await page.mouse.wheel(move[0], move[1]);
  return `scrolled ${direction} by ${step}px`;
}

async function wait(host: ActionHost, args: Args): Promise<string> {
  if (typeof args["text"] === "string") {
    const text = textArg(args, "text", 500);
    await host.page().getByText(text).first().waitFor({ state: "visible", timeout: WAIT_MS_MAX });
    return `waited for "${text}"`;
  }
  const waitMs = integerArg(args, "ms", 100, WAIT_MS_MAX);
  await host.page().waitForTimeout(waitMs);
  assert(waitMs <= WAIT_MS_MAX, "wait must stay bounded");
  return `waited ${waitMs}ms`;
}

async function history(page: Page, action: "back" | "forward" | "reload"): Promise<string> {
  assert(!page.isClosed(), "history action needs an open page");
  if (action === "reload") {
    await page.reload(LOAD);
    return "reloaded the page";
  }
  const response = action === "back" ? await page.goBack(LOAD) : await page.goForward(LOAD);
  assert(response === null || response.status() > 0, "history response status must be valid");
  return `went ${action}`;
}

async function press(host: ActionHost, args: Args): Promise<string> {
  const key = textArg(args, "key", 40);
  if (!KEY_PATTERN.test(key)) throw new Error(`unsupported key "${key}"`);
  await host.page().keyboard.press(key);
  assert(key.length > 0, "pressed key must not be empty");
  return `pressed ${key}`;
}

async function resize(host: ActionHost, args: Args): Promise<string> {
  const width = integerArg(args, "width", VIEWPORT_WIDTH_MIN, VIEWPORT_WIDTH_MAX);
  const height = integerArg(args, "height", VIEWPORT_HEIGHT_MIN, VIEWPORT_HEIGHT_MAX);
  assert(width > 0 && height > 0, "viewport must have an area");
  await host.page().setViewportSize({ width, height });
  assert(host.page().viewportSize()?.width === width, "the viewport must take the new size");
  return `resized the viewport to ${width}x${height}`;
}

export async function performAction(
  host: ActionHost,
  action: BrowserActionName,
  args: Args,
  target: ElementTarget | null,
): Promise<string> {
  assert(action.length > 0, "browser action needs a name");
  assert(host.origin.length > 0, "browser action needs a target origin");
  switch (action) {
    case "snapshot": return "looked at the page";
    case "navigate": return navigate(host, args);
    case "scroll": return scroll(host, args);
    case "wait": return wait(host, args);
    case "press": return press(host, args);
    case "resize": return resize(host, args);
    case "back":
    case "forward":
    case "reload": return history(host.page(), action);
    case "tab": {
      const index = integerArg(args, "index", 0, 10);
      await host.selectPage(index);
      return `switched to tab ${index}`;
    }
    case "dialog": {
      const text = typeof args["text"] === "string" ? textArg(args, "text", 2_000) : null;
      host.setDialogReply(args["accept"] !== false, text);
      return `the next dialog will be ${args["accept"] === false ? "dismissed" : "accepted"}`;
    }
    default: return elementAction(host, action, args, target);
  }
}
