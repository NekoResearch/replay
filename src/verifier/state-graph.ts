import { createHash } from "node:crypto";
import { assert } from "../manifest.ts";
import { BROWSER_ACTIONS_MAX } from "../core/limits.ts";
import type { BrowserSnapshot } from "../server/types.ts";

export interface AppStateNode {
  readonly id: string;
  readonly route: string;
  readonly title: string;
  readonly role: string | null;
  readonly elementCount: number;
  readonly interactiveSummary: string;
  readonly textExcerpt: string;
  readonly firstStepSeq: number;
  readonly lastStepSeq: number;
  readonly visits: number;
}

export interface AppStateEdge {
  readonly from: string | null;
  readonly to: string;
  readonly action: string;
  readonly argsSummary: string;
  readonly stepSeq: number;
  readonly ok: boolean;
}

export interface StateGraphSnapshot {
  readonly version: 1;
  readonly currentStateId: string | null;
  readonly nodes: readonly AppStateNode[];
  readonly edges: readonly AppStateEdge[];
  readonly frontier: readonly string[];
  readonly overflow: boolean;
}

export interface StateGraphSummary {
  readonly nodes: number;
  readonly edges: number;
  readonly frontier: number;
  readonly overflow: boolean;
}

export interface StateRecordResult {
  readonly node: AppStateNode;
  readonly isNew: boolean;
  readonly stored: boolean;
}

export const STATE_GRAPH_NODES_MAX = 500;
export const STATE_GRAPH_EDGES_MAX = 2_000;
export const STATE_GRAPH_FRONTIER_MAX = 64;
export const STATE_CARD_CHARS_MAX = 4_000;
export const FUNCTIONAL_HISTORY_CHARS_MAX = 4_000;
export const FRONTIER_SUMMARY_CHARS_MAX = 2_000;
const STATE_GRAPH_SERIALIZED_CHARS_MAX = 900_000;
const ROUTE_CHARS_MAX = 300;
const TITLE_CHARS_MAX = 120;
const SUMMARY_CHARS_MAX = 500;
const EXCERPT_CHARS_MAX = 240;
const ARGS_SUMMARY_CHARS_MAX = 200;
const STATE_ID_PATTERN = /^[0-9a-f]{64}$/;

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function truncate(value: string, limit: number): string {
  assert(limit > 0, "truncate limit must be positive");
  return value.length > limit ? value.slice(0, limit) : value;
}

function normalizeRoute(url: string): string {
  assert(url.length > 0, "state route needs a URL");
  try {
    const parsed = new URL(url);
    const route = `${parsed.origin}${parsed.pathname}`;
    return truncate(route, ROUTE_CHARS_MAX);
  } catch {
    return truncate(url, ROUTE_CHARS_MAX);
  }
}

function normalizeTextForState(text: string): string {
  const collapsed = collapseWhitespace(text);
  const stable = collapsed.replace(/\d+/g, "#").replace(/[0-9a-f]{12,}/gi, "#");
  return truncate(stable, EXCERPT_CHARS_MAX);
}

function interactiveSummary(snapshot: BrowserSnapshot): string {
  const parts: string[] = [];
  for (const element of snapshot.elements.slice(0, 24)) {
    const label = collapseWhitespace(`${element.role}:${element.label}`).slice(0, 60);
    parts.push(label);
    if (parts.join(" | ").length >= SUMMARY_CHARS_MAX) {
      break;
    }
  }
  return truncate(parts.join(" | "), SUMMARY_CHARS_MAX);
}

function stateIdFor(
  route: string,
  role: string | null,
  summary: string,
  textExcerpt: string,
): string {
  const payload = `${route}\n${role ?? ""}\n${summary}\n${textExcerpt}`;
  const id = createHash("sha256").update(payload).digest("hex");
  assert(STATE_ID_PATTERN.test(id), "state id must be sha256 hex");
  assert(payload.length <= STATE_CARD_CHARS_MAX, "state card must stay bounded");
  return id;
}

function buildNode(
  snapshot: BrowserSnapshot,
  stepSeq: number,
  role: string | null,
): AppStateNode {
  assert(stepSeq >= 0, "state step sequence must be non-negative");
  const route = normalizeRoute(snapshot.url);
  const title = truncate(collapseWhitespace(snapshot.title), TITLE_CHARS_MAX);
  const summary = interactiveSummary(snapshot);
  const excerpt = normalizeTextForState(snapshot.text);
  const id = stateIdFor(route, role, summary, excerpt);
  const node: AppStateNode = {
    id,
    route,
    title,
    role,
    elementCount: snapshot.elements.length,
    interactiveSummary: summary,
    textExcerpt: excerpt,
    firstStepSeq: stepSeq,
    lastStepSeq: stepSeq,
    visits: 1,
  };
  assert(JSON.stringify(node).length <= STATE_CARD_CHARS_MAX, "state node must stay bounded");
  assert(node.id.length === 64, "state node id must be 64 hex chars");
  return node;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseAppStateNode(raw: unknown): AppStateNode | null {
  if (!isRecord(raw)) {
    return null;
  }
  const id = raw["id"];
  const route = raw["route"];
  const title = raw["title"];
  const role = raw["role"];
  const elementCount = raw["elementCount"];
  const summary = raw["interactiveSummary"];
  const excerpt = raw["textExcerpt"];
  const firstStepSeq = raw["firstStepSeq"];
  const lastStepSeq = raw["lastStepSeq"];
  const visits = raw["visits"];
  if (
    typeof id !== "string" || !STATE_ID_PATTERN.test(id) ||
    typeof route !== "string" || route.length === 0 || route.length > ROUTE_CHARS_MAX ||
    typeof title !== "string" || title.length > TITLE_CHARS_MAX ||
    (role !== null && (typeof role !== "string" || role.length > 64)) ||
    typeof elementCount !== "number" || !Number.isInteger(elementCount) ||
    elementCount < 0 || elementCount > 90 ||
    typeof summary !== "string" || summary.length > SUMMARY_CHARS_MAX ||
    typeof excerpt !== "string" || excerpt.length > EXCERPT_CHARS_MAX ||
    typeof firstStepSeq !== "number" || !Number.isInteger(firstStepSeq) ||
    firstStepSeq < 0 || firstStepSeq > BROWSER_ACTIONS_MAX ||
    typeof lastStepSeq !== "number" || !Number.isInteger(lastStepSeq) ||
    lastStepSeq < firstStepSeq || lastStepSeq > BROWSER_ACTIONS_MAX ||
    typeof visits !== "number" || !Number.isInteger(visits) || visits < 1
  ) {
    return null;
  }
  const node: AppStateNode = {
    id,
    route,
    title,
    role,
    elementCount,
    interactiveSummary: summary,
    textExcerpt: excerpt,
    firstStepSeq,
    lastStepSeq,
    visits,
  };
  return JSON.stringify(node).length <= STATE_CARD_CHARS_MAX ? node : null;
}

function parseEdge(raw: unknown, nodeIds: ReadonlySet<string>): AppStateEdge | null {
  if (!isRecord(raw)) {
    return null;
  }
  const from = raw["from"];
  const to = raw["to"];
  const action = raw["action"];
  const argsSummary = raw["argsSummary"];
  const stepSeq = raw["stepSeq"];
  const ok = raw["ok"];
  if (
    (from !== null && (typeof from !== "string" || !STATE_ID_PATTERN.test(from))) ||
    typeof to !== "string" || !STATE_ID_PATTERN.test(to) ||
    typeof action !== "string" || action.length === 0 || action.length > 40 ||
    typeof argsSummary !== "string" || argsSummary.length > ARGS_SUMMARY_CHARS_MAX ||
    typeof stepSeq !== "number" || !Number.isInteger(stepSeq) || stepSeq < 0 ||
    stepSeq > BROWSER_ACTIONS_MAX ||
    typeof ok !== "boolean"
  ) {
    return null;
  }
  if (!nodeIds.has(to) || (from !== null && !nodeIds.has(from))) {
    return null;
  }
  return { from, to, action, argsSummary, stepSeq, ok };
}

export class StateGraph {
  private readonly nodeMap = new Map<string, AppStateNode>();
  private readonly edgeList: AppStateEdge[] = [];
  private readonly frontierIds: string[] = [];
  private readonly expanded = new Set<string>();
  private current: string | null = null;
  private graphOverflow = false;

  static fromSnapshot(raw: unknown): StateGraph | null {
    if (!isRecord(raw) || raw["version"] !== 1) {
      return null;
    }
    const rawNodes = raw["nodes"];
    const rawEdges = raw["edges"];
    const rawFrontier = raw["frontier"];
    const current = raw["currentStateId"];
    const overflow = raw["overflow"];
    if (
      !Array.isArray(rawNodes) || rawNodes.length > STATE_GRAPH_NODES_MAX ||
      !Array.isArray(rawEdges) || rawEdges.length > STATE_GRAPH_EDGES_MAX ||
      !Array.isArray(rawFrontier) || rawFrontier.length > STATE_GRAPH_FRONTIER_MAX ||
      typeof overflow !== "boolean" ||
      (current !== null && (typeof current !== "string" || !STATE_ID_PATTERN.test(current)))
    ) {
      return null;
    }
    const graph = new StateGraph();
    for (const item of rawNodes) {
      const node = parseAppStateNode(item);
      if (node === null || graph.nodeMap.has(node.id)) {
        return null;
      }
      graph.nodeMap.set(node.id, node);
    }
    const nodeIds = new Set(graph.nodeMap.keys());
    for (const item of rawEdges) {
      const edge = parseEdge(item, nodeIds);
      if (edge === null) {
        return null;
      }
      graph.edgeList.push(edge);
      if (edge.from !== null) {
        graph.expanded.add(edge.from);
      }
    }
    for (const item of rawFrontier) {
      if (typeof item !== "string" || !nodeIds.has(item) || graph.expanded.has(item)) {
        return null;
      }
      if (!graph.frontierIds.includes(item)) {
        graph.frontierIds.push(item);
      }
    }
    if (current !== null && !nodeIds.has(current)) {
      return null;
    }
    graph.current = current;
    graph.graphOverflow = overflow;
    const serialized = JSON.stringify(graph.toSnapshot());
    return serialized.length <= STATE_GRAPH_SERIALIZED_CHARS_MAX ? graph : null;
  }

  get currentStateId(): string | null {
    return this.current;
  }

  setCurrentStateId(id: string | null): void {
    if (id !== null && !this.nodeMap.has(id)) {
      return;
    }
    this.current = id;
  }

  node(id: string): AppStateNode | null {
    return this.nodeMap.get(id) ?? null;
  }

  recordState(
    snapshot: BrowserSnapshot,
    stepSeq: number,
    role: string | null = null,
  ): StateRecordResult {
    assert(stepSeq >= 0 && stepSeq <= BROWSER_ACTIONS_MAX, "state step sequence range");
    const built = buildNode(snapshot, stepSeq, role);
    const existing = this.nodeMap.get(built.id);
    if (existing !== undefined) {
      const updated: AppStateNode = {
        ...existing,
        lastStepSeq: Math.max(existing.lastStepSeq, stepSeq),
        visits: existing.visits + 1,
      };
      this.nodeMap.set(built.id, updated);
      this.current = built.id;
      assert(this.nodeMap.size <= STATE_GRAPH_NODES_MAX, "state graph nodes bounded");
      return { node: updated, isNew: false, stored: true };
    }
    if (this.nodeMap.size >= STATE_GRAPH_NODES_MAX) {
      this.graphOverflow = true;
      return { node: built, isNew: false, stored: false };
    }
    this.nodeMap.set(built.id, built);
    this.current = built.id;
    if (!this.expanded.has(built.id)) {
      this.pushFrontier(built.id);
    }
    assert(this.nodeMap.size <= STATE_GRAPH_NODES_MAX, "state graph node cap");
    assert(this.frontierIds.length <= STATE_GRAPH_FRONTIER_MAX, "state graph frontier cap");
    return { node: built, isNew: true, stored: true };
  }

  private pushFrontier(id: string): void {
    assert(STATE_GRAPH_FRONTIER_MAX > 0, "frontier limit must be positive");
    if (this.frontierIds.includes(id)) {
      return;
    }
    if (this.frontierIds.length >= STATE_GRAPH_FRONTIER_MAX) {
      this.frontierIds.shift();
    }
    this.frontierIds.push(id);
  }

  addEdge(
    fromId: string | null,
    toId: string,
    action: string,
    argsSummary: string,
    stepSeq: number,
    ok: boolean,
  ): AppStateEdge | null {
    assert(action.length > 0 && action.length <= 40, "state edge action must be bounded");
    assert(stepSeq >= 0 && stepSeq <= BROWSER_ACTIONS_MAX, "state edge sequence range");
    if (!this.nodeMap.has(toId)) {
      return null;
    }
    if (fromId !== null && !this.nodeMap.has(fromId)) {
      return null;
    }
    if (this.edgeList.length >= STATE_GRAPH_EDGES_MAX) {
      this.graphOverflow = true;
      return null;
    }
    const edge: AppStateEdge = {
      from: fromId,
      to: toId,
      action: truncate(action, 40),
      argsSummary: truncate(collapseWhitespace(argsSummary), ARGS_SUMMARY_CHARS_MAX),
      stepSeq,
      ok,
    };
    this.edgeList.push(edge);
    if (fromId !== null) {
      this.expanded.add(fromId);
      const index = this.frontierIds.indexOf(fromId);
      if (index !== -1) {
        this.frontierIds.splice(index, 1);
      }
    }
    assert(this.edgeList.length <= STATE_GRAPH_EDGES_MAX, "state edge cap");
    return edge;
  }

  summary(): StateGraphSummary {
    return {
      nodes: this.nodeMap.size,
      edges: this.edgeList.length,
      frontier: this.frontierIds.length,
      overflow: this.graphOverflow,
    };
  }

  frontierNodes(): AppStateNode[] {
    const nodes: AppStateNode[] = [];
    for (const id of this.frontierIds) {
      const node = this.nodeMap.get(id);
      if (node !== undefined) {
        nodes.push(node);
      }
    }
    return nodes;
  }

  frontierSummary(): string {
    const frontier = this.frontierNodes();
    if (frontier.length === 0) {
      return "No unexplored states recorded.";
    }
    const lines = frontier.slice(0, 12).map((node) => {
      const title = node.title.length > 0 ? `"${node.title}"` : "(untitled)";
      return `${node.route} ${title} [${node.elementCount} interactive]`;
    });
    const text = truncate(lines.join("\n"), FRONTIER_SUMMARY_CHARS_MAX);
    assert(text.length <= FRONTIER_SUMMARY_CHARS_MAX, "frontier summary must stay bounded");
    return text;
  }

  functionalHistory(maxEntries = 12): string {
    assert(maxEntries >= 1 && maxEntries <= 40, "functional history entry bound");
    if (this.edgeList.length === 0) {
      return "No actions recorded yet.";
    }
    const edges = this.edgeList.slice(-maxEntries);
    const lines = edges.map((edge) => {
      const target = this.nodeMap.get(edge.to);
      const route = target?.route ?? edge.to.slice(0, 12);
      const title = target?.title ?? "";
      const args = edge.argsSummary.length > 0 ? ` ${edge.argsSummary}` : "";
      const status = edge.ok ? "" : " [failed]";
      return `${edge.stepSeq}. ${edge.action}${args} -> ${route}${
        title.length > 0 ? ` "${truncate(title, 60)}"` : ""
      }${status}`;
    });
    const text = truncate(lines.join("\n"), FUNCTIONAL_HISTORY_CHARS_MAX);
    assert(text.length <= FUNCTIONAL_HISTORY_CHARS_MAX, "functional history must stay bounded");
    return text;
  }

  toSnapshot(): StateGraphSnapshot {
    const snapshot: StateGraphSnapshot = {
      version: 1,
      currentStateId: this.current,
      nodes: [...this.nodeMap.values()],
      edges: [...this.edgeList],
      frontier: [...this.frontierIds],
      overflow: this.graphOverflow,
    };
    assert(snapshot.nodes.length <= STATE_GRAPH_NODES_MAX, "snapshot node cap");
    assert(snapshot.edges.length <= STATE_GRAPH_EDGES_MAX, "snapshot edge cap");
    assert(snapshot.frontier.length <= STATE_GRAPH_FRONTIER_MAX, "snapshot frontier cap");
    const serialized = JSON.stringify(snapshot);
    assert(serialized.length <= STATE_GRAPH_SERIALIZED_CHARS_MAX, "snapshot size cap");
    return snapshot;
  }
}
