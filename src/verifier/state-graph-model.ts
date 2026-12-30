import { assert } from "../manifest.ts";
import {
  finalizeSoftwareModel,
  type SoftwareModel,
  type State,
  type Transition,
} from "../core/invariants/model.ts";
import { parseExpression } from "../core/invariants/expression.ts";
import type { StateGraphSnapshot } from "./state-graph.ts";

const GRAPH_STATES_MAX = 128;
const GRAPH_TRANSITIONS_MAX = 256;

function graphStateId(nodeId: string): string {
  assert(nodeId.length > 0, "graph node needs an id");
  const id = `trace.state.${nodeId.slice(0, 16)}`;
  assert(id.length <= 80, "graph state id must be bounded");
  return id;
}

export function modelWithStateGraph(
  model: SoftwareModel,
  snapshot: StateGraphSnapshot,
): SoftwareModel {
  assert(model.version === 1, "state graph merge needs a valid model");
  if (snapshot.nodes.length === 0) return model;
  const existingStates = new Set(model.states.map((state) => state.id));
  const stateById = new Map<string, string>();
  const addedStates: State[] = [];
  const stateCheck = parseExpression("page.ready == true");
  for (const node of snapshot.nodes.slice(0, GRAPH_STATES_MAX)) {
    const id = graphStateId(node.id);
    stateById.set(node.id, id);
    if (existingStates.has(id)) continue;
    addedStates.push({
      id,
      name: node.title || node.route,
      route: node.route,
      selfCheck: stateCheck,
      provenance: "trace",
    });
  }
  const addedTransitions: Transition[] = [];
  for (let index = 0; index < snapshot.edges.length; index += 1) {
    const edge = snapshot.edges[index];
    if (edge === undefined || addedTransitions.length >= GRAPH_TRANSITIONS_MAX) break;
    const from = edge.from === null ? null : stateById.get(edge.from) ?? null;
    const to = stateById.get(edge.to);
    if (to === undefined) continue;
    addedTransitions.push({
      id: `trace.transition.${String(index + 1).padStart(3, "0")}`,
      description: `${edge.action} ${edge.argsSummary}`.slice(0, 200),
      fromStateIds: from === null ? [] : [from],
      toStateId: to,
      operationId: null,
      preconditions: [stateCheck],
      postconditions: [stateCheck],
      provenance: "trace",
    });
  }
  const states = [...model.states, ...addedStates].slice(0, 128);
  const transitions = [...model.transitions, ...addedTransitions].slice(0, 256);
  const merged = finalizeSoftwareModel({ ...model, states, transitions });
  assert(merged.states.length >= model.states.length, "state graph merge cannot drop states");
  assert(merged.transitions.length >= model.transitions.length, "merge cannot drop transitions");
  assert(addedStates.every((state) => state.selfCheck !== null), "trace states carry self checks");
  assert(addedTransitions.every((transition) =>
    transition.preconditions.length > 0 && transition.postconditions.length > 0),
    "trace transitions carry pre and postconditions");
  return merged;
}
