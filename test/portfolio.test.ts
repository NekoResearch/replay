import { describe, expect, test } from "bun:test";
import {
  buildMissionPortfolio,
  completeActiveMission,
  discoverCapabilities,
  missionPromptLines,
  portfolioCoverage,
  selectNextMission,
  recordPlannerTurn,
  updateDiscovery,
} from "../src/core/portfolio.ts";

function snapshot(url: string, text: string, elements: readonly {
  ref: string;
  role: string;
  label: string;
  detail?: string;
}[]) {
  return {
    url,
    title: "Application",
    text,
    elements: elements.map((element) => ({
      ref: element.ref,
      role: element.role,
      label: element.label,
      detail: element.detail ?? "",
    })),
  };
}

describe("capability discovery and mission portfolio", () => {
  test("discovers generic functional capabilities before visual ones", () => {
    const discovery = discoverCapabilities({
      snapshot: snapshot("http://app.test/list", "Create new record filter sort search", [
        { ref: "e1", role: "button", label: "New record" },
        { ref: "e2", role: "button", label: "Delete" },
        { ref: "e3", role: "textbox", label: "Search" },
        { ref: "e4", role: "link", label: "Settings" },
      ]),
      networkPaths: ["/api/records", "/api/schema"],
      hasShell: true,
    });
    const ids = discovery.capabilities.map((item) => item.id);
    expect(ids).toContain("operation.create");
    expect(ids).toContain("query.filter");
    expect(ids).toContain("settings.preferences");
    expect(ids).toContain("api.backend");
    expect(discovery.routes).toContain("/list");
    const portfolio = buildMissionPortfolio(discovery, { nowMs: 10 });
    const scheduled = selectNextMission(portfolio, 11);
    const active = scheduled.missions.find((mission) => mission.id === scheduled.activeMissionId);
    expect(active?.band).toBe("functional");
    expect(portfolio.missions.map((mission) => mission.band)).not.toContain("visual");
    expect(portfolio.missions.some((mission) =>
      mission.title.toLowerCase().includes("create")
    )).toBe(true);
  });

  test("discovers post-login capabilities without benchmark names", () => {
    const discovery = discoverCapabilities({
      snapshot: snapshot("http://app.test/dashboards", "Data model workflow dashboard filter", [
        { ref: "e1", role: "button", label: "New dashboard" },
        { ref: "e2", role: "link", label: "Data model" },
        { ref: "e3", role: "link", label: "Workflows" },
      ]),
      routes: ["/dashboards", "/settings/data-model"],
      roles: ["admin", "viewer"],
    });
    const ids = discovery.capabilities.map((item) => item.id);
    expect(ids).toContain("schema.data-model");
    expect(ids).toContain("dashboard.analytics");
    expect(ids).toContain("workflow.automation");
    expect(ids).toContain("role.admin");
    expect(JSON.stringify(discovery).toLowerCase()).not.toContain("metabase");
    expect(JSON.stringify(discovery).toLowerCase()).not.toContain("twenty");
  });

  test("schedules required claims and regressions first and tracks coverage", () => {
    const discovery = discoverCapabilities({
      snapshot: snapshot("http://app.test/", "Create record filter search", [
        { ref: "e1", role: "button", label: "Create" },
      ]),
    });
    let state = buildMissionPortfolio(discovery, {
      requiredClaims: ["health", "home"],
      regressionCount: 2,
      nowMs: 100,
    });
    state = selectNextMission(state, 110);
    const active = state.missions.find((mission) => mission.id === state.activeMissionId);
    expect(active?.band).toBe("required");
    state = completeActiveMission(state, "completed", {
      nowMs: 120,
      candidateIds: ["cand-01"],
      yieldScore: 3,
    });
    expect(portfolioCoverage(state).done).toBe(1);
    state = selectNextMission(state, 130);
    const next = state.missions.find((mission) => mission.id === state.activeMissionId);
    expect(next?.id).toBe("mission-regressions");
    expect(missionPromptLines(state).join("\n")).toContain("Active mission");
  });

  test("stalls block a barren mission and return to the portfolio", () => {
    const discovery = discoverCapabilities({
      snapshot: snapshot("http://app.test/", "Create record filter search", [
        { ref: "e1", role: "button", label: "Create" },
      ]),
    });
    let state = selectNextMission(buildMissionPortfolio(discovery, { nowMs: 10 }), 20);
    const firstId = state.activeMissionId;
    for (let turn = 0; turn < 6; turn += 1) {
      state = recordPlannerTurn(state, false, 30 + turn);
    }
    expect(state.missions.find((mission) => mission.id === firstId)?.status).toBe("blocked");
    expect(state.activeMissionId).toBeNull();
    const selected = selectNextMission(state, 100);
    expect(selected.activeMissionId).not.toBeNull();
  });

  test("keeps stable mission ids and cumulative capabilities across discovery updates", () => {
    const initial = discoverCapabilities({
      snapshot: snapshot("http://app.test/settings", "Settings preferences", [
        { ref: "e1", role: "link", label: "Settings" },
      ]),
    });
    let state = buildMissionPortfolio(initial, { nowMs: 1 });
    const before = state.missions.map((mission) => mission.id);
    const nextDiscovery = discoverCapabilities({
      snapshot: snapshot("http://app.test/", "Create record filter search", [
        { ref: "e1", role: "button", label: "Create" },
      ]),
      routes: ["/create"],
    });
    state = updateDiscovery(state, nextDiscovery, { nowMs: 2 });
    const ids = state.missions.map((mission) => mission.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.filter((id) => before.includes(id)).length).toBe(before.length);
    expect(state.discovery.capabilities.some((item) =>
      item.id === "settings.preferences"
    )).toBe(true);
    expect(state.discovery.capabilities.some((item) => item.id === "operation.create")).toBe(true);
    expect(state.discovery.routes).toContain("/create");
  });

  test("repeated no-yield mission completions saturate without crashing", () => {
    const discovery = discoverCapabilities({
      snapshot: snapshot("http://app.test/", "Create record filter search", [
        { ref: "e1", role: "button", label: "Create" },
      ]),
    });
    let state = buildMissionPortfolio(discovery, { nowMs: 1 });
    for (let turn = 0; turn < 8; turn += 1) {
      state = selectNextMission(state, 10 + turn);
      if (state.activeMissionId === null) break;
      state = completeActiveMission(state, "no_yield", { nowMs: 20 + turn });
    }
    expect(state.consecutiveNoYieldMissions).toBeLessThanOrEqual(4);
    expect(state.activeMissionId).toBeNull();
  });

  test("merges new post-login capabilities into an existing portfolio", () => {
    const initial = discoverCapabilities({
      snapshot: snapshot("http://app.test/login", "Sign in password", [
        { ref: "e1", role: "textbox", label: "Username" },
        { ref: "e2", role: "textbox", label: "Password" },
        { ref: "e3", role: "button", label: "Sign in" },
      ]),
    });
    let state = selectNextMission(buildMissionPortfolio(initial, { nowMs: 1 }), 2);
    expect(state.missions[0]?.title).toContain("authentication");
    const afterLogin = discoverCapabilities({
      snapshot: snapshot("http://app.test/records", "Data model filter dashboard workflow", [
        { ref: "e1", role: "button", label: "New record" },
        { ref: "e2", role: "textbox", label: "Search" },
      ]),
      routes: ["/records", "/settings/schema"],
    });
    state = updateDiscovery(state, afterLogin, { nowMs: 5 });
    const ids = state.missions.map((mission) => mission.capabilityId);
    expect(ids).toContain("schema.data-model");
    expect(ids).toContain("dashboard.analytics");
    expect(state.discovery.routes).toContain("/settings/schema");
  });
});
