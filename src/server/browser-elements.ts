import type { Frame, Locator, Page } from "playwright-core";
import { snapshotNodes } from "../core/browser-snapshot.ts";
import { assert } from "../manifest.ts";

export interface ElementTarget {
  readonly targetRole: string;
  readonly targetLabel: string;
  readonly targetIndex: number;
}

const REF_PATTERN = /^(?:f\d{1,4})?e\d{1,6}$/;
const FRAMES_MAX = 20;
const LABEL_CHARS_MAX = 160;
const SEMANTIC_WAIT_MS = 2_000;
export const INTERACTIVE_SELECTOR = [
  "a[href]", "button", "input", "select", "textarea", "summary", "canvas",
  "[role=button]", "[role=link]", "[role=tab]", "[role=menuitem]", "[role=checkbox]",
  "[role=switch]", "[role=radio]", "[contenteditable=true]", "[onclick]",
].join(", ");

function framePrefix(ref: string): string {
  assert(REF_PATTERN.test(ref), "frame prefix needs a valid ref");
  const prefix = /^f\d+/.exec(ref)?.[0] ?? "";
  assert(prefix.length < ref.length, "frame prefix must be shorter than its ref");
  return prefix;
}

export function describeRef(tree: string, ref: string): ElementTarget | null {
  if (!REF_PATTERN.test(ref)) return null;
  const nodes = snapshotNodes(tree);
  const position = nodes.findIndex((node) => node.ref === ref);
  const found = nodes[position];
  if (found === undefined) return null;
  const prefix = framePrefix(ref);
  const targetIndex = nodes.slice(0, position).filter((node) => {
    const sameFrame = (node.ref === null ? "" : framePrefix(node.ref)) === prefix;
    const sameLabel = found.label.length === 0 || node.label === found.label;
    return sameFrame && sameLabel && node.role === found.role;
  }).length;
  assert(targetIndex <= position, "element index cannot exceed its position");
  return { targetRole: found.role, targetLabel: found.label, targetIndex };
}

function semanticLocators(frame: Frame, target: ElementTarget): Locator[] {
  assert(target.targetRole.length > 0, "semantic target needs a role");
  assert(target.targetIndex >= 0, "semantic target index must be non-negative");
  const { targetRole, targetLabel, targetIndex } = target;
  if (targetRole === "generic") {
    if (targetLabel.length === 0) return [];
    return [frame.getByText(targetLabel, { exact: true }).nth(targetIndex)];
  }
  const role = targetRole as Parameters<Frame["getByRole"]>[0];
  if (targetLabel.length === 0) return [frame.getByRole(role).nth(targetIndex)];
  return [
    frame.getByRole(role, { name: targetLabel, exact: true }).nth(targetIndex),
    frame.getByRole(role, { name: targetLabel }).nth(targetIndex),
    frame.getByLabel(targetLabel).nth(targetIndex),
    frame.getByPlaceholder(targetLabel).nth(targetIndex),
    frame.getByText(targetLabel, { exact: true }).nth(targetIndex),
  ];
}

async function findSemantic(page: Page, target: ElementTarget): Promise<Locator | null> {
  assert(!page.isClosed(), "semantic lookup needs an open page");
  const waitUntilMs = performance.now() + SEMANTIC_WAIT_MS;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const frames = page.frames().slice(0, FRAMES_MAX);
    for (const locator of frames.flatMap((frame) => semanticLocators(frame, target))) {
      if (await locator.isVisible().catch(() => false)) return locator;
    }
    if (performance.now() >= waitUntilMs) return null;
    await page.waitForTimeout(100);
  }
  assert(page.frames().length > 0, "open page must have a frame");
  return null;
}

export function readElementTarget(args: Readonly<Record<string, unknown>>): ElementTarget | null {
  const role = args["targetRole"];
  const label = args["targetLabel"];
  const index = args["targetIndex"] ?? 0;
  if (typeof role !== "string" || typeof label !== "string") return null;
  if (role.length === 0 || role.length > 40 || label.length > LABEL_CHARS_MAX) {
    throw new Error("targetRole and targetLabel must be bounded text");
  }
  if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index > 1_000) {
    throw new Error("targetIndex must be an integer in [0, 1000]");
  }
  assert(role.length > 0, "element target role must not be empty");
  return { targetRole: role, targetLabel: label, targetIndex: index };
}

export async function resolveElement(
  page: Page,
  args: Readonly<Record<string, unknown>>,
  refMode: "snapshot" | "position",
  refKey = "ref",
): Promise<Locator> {
  assert(!page.isClosed(), "element lookup needs an open page");
  const target = refKey === "ref" ? readElementTarget(args) : null;
  if (target !== null) {
    const found = await findSemantic(page, target);
    if (found !== null) return found;
    throw new Error(`no visible ${target.targetRole} named "${target.targetLabel}"`);
  }
  const ref = args[refKey];
  if (typeof ref !== "string" || !REF_PATTERN.test(ref)) {
    throw new Error(`${refKey} must be an element ref from the latest page state, like e12`);
  }
  if (refMode === "snapshot") {
    const locator = page.getByRef(ref);
    if (await locator.count() > 0) return locator;
    throw new Error(`${ref} is no longer on the page; use a ref from the latest page state`);
  }
  const position = Number(/(\d+)$/.exec(ref)?.[1] ?? "0");
  if (position < 1) throw new Error("positional ref starts at e1");
  assert(Number.isInteger(position), "element position must be an integer");
  return page.locator(INTERACTIVE_SELECTOR).filter({ visible: true }).nth(position - 1);
}
