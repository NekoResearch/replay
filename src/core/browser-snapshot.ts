import { assert } from "../manifest.ts";

export const SNAPSHOT_TREE_CHARS_MAX = 200_000;
export const SNAPSHOT_TEXT_CHARS_MAX = 100_000;
const SNAPSHOT_LINES_MAX = 20_000;
const LABEL_CHARS_MAX = 160;
const LINE_PATTERN = /^\s*- '?([a-z]+)(?: "((?:[^"\\]|\\.)*)")?(.*)$/;
const VALUE_ROLES: ReadonlySet<string> = new Set([
  "textbox", "searchbox", "combobox", "spinbutton", "slider",
]);

export interface BrowserViewport {
  readonly width: number;
  readonly height: number;
}

export interface BrowserSnapshot {
  readonly url: string;
  readonly title: string;
  readonly tree: string;
  readonly text: string;
  readonly viewport: BrowserViewport;
}

export interface SnapshotNode {
  readonly role: string;
  readonly label: string;
  readonly ref: string | null;
}

export function assertBrowserSnapshot(value: BrowserSnapshot): void {
  assert(value.url.length > 0, "browser snapshot needs a URL");
  assert(value.tree.length <= SNAPSHOT_TREE_CHARS_MAX, "browser snapshot tree must stay bounded");
  assert(value.text.length <= SNAPSHOT_TEXT_CHARS_MAX, "browser snapshot text must stay bounded");
}

function parseSnapshotLine(line: string): SnapshotNode | null {
  assert(!line.includes("\n"), "snapshot line must be a single line");
  const match = LINE_PATTERN.exec(line);
  if (match === null) return null;
  const role = match[1] ?? "generic";
  const rest = match[3] ?? "";
  const content = VALUE_ROLES.has(role) ? "" : /(?:^|\]): (.+?)'?$/.exec(rest)?.[1] ?? "";
  const label = (match[2] ?? content).replace(/\\(.)/g, "$1").slice(0, LABEL_CHARS_MAX);
  assert(label.length <= LABEL_CHARS_MAX, "snapshot label must stay bounded");
  return { role, label, ref: /\[ref=(\w+)\]/.exec(rest)?.[1] ?? null };
}

export function snapshotNodes(tree: string): readonly SnapshotNode[] {
  assert(tree.length <= SNAPSHOT_TREE_CHARS_MAX, "snapshot tree must stay bounded");
  const lines = tree.split("\n").slice(0, SNAPSHOT_LINES_MAX);
  const nodes = lines.map(parseSnapshotLine).filter((node): node is SnapshotNode => node !== null);
  assert(nodes.length <= SNAPSHOT_LINES_MAX, "snapshot nodes must stay bounded");
  return nodes;
}

export function visibleText(snapshot: BrowserSnapshot): string {
  assertBrowserSnapshot(snapshot);
  const labels = snapshotNodes(snapshot.tree).map((node) => node.label);
  const text = [snapshot.title, snapshot.url, snapshot.text, ...labels].join("\n");
  assert(text.length > 0, "visible text includes the page URL");
  return text;
}
