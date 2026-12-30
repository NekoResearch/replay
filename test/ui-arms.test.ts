import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";

import { createHandler } from "../src/server/server.ts";
import { chromiumStatus } from "../src/server/chromium.ts";
import { SessionManager } from "../src/server/manager.ts";
import type { CatalogSnapshot, ModelCatalog } from "../src/server/providers.ts";
import { SessionStore } from "../src/server/store.ts";
import { TargetStore } from "../src/server/targets.ts";
import type { RiskPlanner, RiskPlanResult } from "../src/server/risk-planner.ts";
import type { PlannedDirection } from "../src/core/directions.ts";
import type { SessionEvent, SessionRecord } from "../src/server/types.ts";

const chromiumAvailable = chromiumStatus().installed;
const root = mkdtempSync(join(tmpdir(), "replay-ui-arms-"));
const screenshotDir = process.env["REPLAY_UI_SCREENSHOT_DIR"] ?? join(root, "screenshots");
const ARTIFACT_FILES = [
  "plan.json",
  "scenario.json",
  "report.json",
  "coverage.json",
  "states.json",
];

function git(dir: string, args: readonly string[]): void {
  const result = Bun.spawnSync(["git", "-C", dir, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(result.exitCode).toBe(0);
}

function fixtureRepo(): string {
  const repo = join(root, "repo");
  mkdirSync(join(repo, ".replay", "target"), { recursive: true });
  writeFileSync(join(repo, "app.py"), "def save():\n    return True\n");
  writeFileSync(join(repo, ".replay", "target", "Dockerfile"), "FROM scratch\n");
  const manifest = {
    version: 1,
    id: "ui-fixture",
    name: "UI Fixture",
    build: { kind: "dockerfile", dockerfile: ".replay/target/Dockerfile", context: "." },
    entryPort: 8080,
    health: { path: "/health", expectStatus: 200 },
    env: {},
  };
  writeFileSync(join(repo, ".replay", "target.json"), `${JSON.stringify(manifest)}\n`);
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["config", "user.email", "ui-test@example.com"]);
  git(repo, ["config", "user.name", "Replay UI Test"]);
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-qm", "base"]);
  git(repo, ["checkout", "-q", "-b", "feature/bookmarks"]);
  writeFileSync(join(repo, "app.py"), "def save():\n    return False\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-qm", "feature"]);
  return repo;
}

function fakeCatalog(): ModelCatalog {
  const snapshot: CatalogSnapshot = {
    models: [{
      id: "opencode/deepseek-v4.1-flash",
      providerId: "opencode",
      providerName: "OpenCode",
      modelId: "deepseek-v4.1-flash",
      name: "DeepSeek V4.1 Flash",
    }],
    providers: [{
      id: "opencode",
      name: "OpenCode",
      configured: true,
      keySource: "settings",
      defaultModel: "opencode/deepseek-v4.1-flash",
      modelCount: 1,
    }],
    defaultModel: "opencode/deepseek-v4.1-flash",
    error: null,
  };
  return {
    snapshot: async () => snapshot,
    invalidate: async () => snapshot,
  } as unknown as ModelCatalog;
}

function riskDirection(): PlannedDirection {
  return {
    id: "risk-01",
    label: "Bookmark save regression",
    brief: "New bookmark submissions may no longer persist.",
    claimIds: [],
    regressionIds: [],
    roleIds: [],
    arm: "white-box",
    source: "code-risk",
    riskHypotheses: [
      {
        id: "hyp-1",
        statement: "Submitting a new bookmark does not save it",
        observable: "Created bookmark appears in the list after reload",
        entryPath: "/bookmarks/new",
      },
      {
        id: "hyp-2",
        statement: "Success redirect masks the missing save",
        observable: "List omits the bookmark after returning from the form",
        entryPath: "/bookmarks",
      },
    ],
    entryPaths: ["/bookmarks", "/bookmarks/new"],
    scope: ["app.py"],
    suggestedChecks: ["created_record_appears", "reload_persists"],
    priority: 1,
    budget: { browserActions: 18, sourceReads: 5, shellCalls: 8 },
  };
}

function blackBoxDirection(): PlannedDirection {
  return {
    id: "dir-01",
    label: "Primary flows",
    brief: "Follow the main bookmark creation journey from the landing page.",
    claimIds: [],
    regressionIds: [],
    roleIds: [],
    arm: "black-box",
    source: "black-box-lens",
    riskHypotheses: [],
    entryPaths: ["/"],
    scope: [],
    suggestedChecks: [],
    priority: 1,
    budget: { browserActions: 20, sourceReads: 0, shellCalls: 6 },
  };
}

function fakeRiskPlanner(): RiskPlanner {
  return async (input): Promise<RiskPlanResult> => ({
    version: 1,
    arm: "white-box",
    model: input.model,
    kind: input.kind,
    revision: input.revision,
    base: input.base,
    changedFiles: [...input.source.changedFiles],
    allowedFilesCount: 4,
    maxDirections: input.maxDirections,
    durationMs: 1_200,
    promptChars: 900,
    rawText: null,
    directions: [riskDirection()],
    dropped: [{ index: 2, reason: "duplicate risk hypothesis" }],
    error: null,
    usage: {
      inputTokens: 400,
      outputTokens: 120,
      totalTokens: 520,
      costUsd: null,
      estimated: false,
    },
  });
}

function directionsArtifact(
  selected: PlannedDirection,
  directions: readonly PlannedDirection[],
  planning: RiskPlanResult | null,
) {
  return {
    version: 1,
    arms: ["black-box", "white-box"],
    selectedDirection: selected,
    directions,
    riskPlan: planning,
    dropped: planning?.dropped ?? [],
    plannerError: planning?.error ?? null,
  };
}

function event(
  seq: number,
  ts: number,
  type: string,
  data: Record<string, unknown>,
): SessionEvent {
  return { seq, ts, type, data };
}

function baseRecord(overrides: Partial<SessionRecord> & { readonly id: string }): SessionRecord {
  return {
    label: null,
    instruction: "Verify the bookmark feature branch.",
    targetUrl: "http://127.0.0.1:4174/books/",
    maxSteps: 20,
    targetRoot: null,
    targetInstance: null,
    targetId: null,
    targetName: null,
    targetDescription: null,
    source: null,
    groupId: "g-ui-12345678",
    direction: null,
    directionId: null,
    arm: null,
    directionBudget: null,
    recording: "fast",
    verification: null,
    targetBinding: null,
    model: "opencode/deepseek-v4.1-flash",
    status: "completed",
    verdict: "inconclusive",
    summary: "No reproducible defect.",
    findings: [],
    unverifiedFindings: [],
    referee: {
      version: 1,
      mode: "verified",
      verdict: "inconclusive",
      summary: "No reproducible defect.",
      claims: [],
      candidates: [],
      confirmedFindings: 0,
      unverifiedFindings: 0,
      detectorIssues: 0,
      coverageMet: true,
      budgetExhausted: false,
      runtimeBlocked: false,
    },
    error: null,
    startedAt: Date.now() - 20_000,
    finishedAt: Date.now() - 5_000,
    durationMs: 15_000,
    stepCount: 2,
    artifacts: { video: null, trace: null, telemetry: null },
    usage: {
      inputTokens: 600,
      outputTokens: 300,
      totalTokens: 900,
      costUsd: 0.005,
      estimated: false,
      steps: 2,
    },
    ...overrides,
    id: overrides.id,
  } as SessionRecord;
}

function seedSession(
  store: SessionStore,
  record: SessionRecord,
  artifact: unknown,
  events: readonly SessionEvent[],
): void {
  store.create(record);
  const dir = store.artifactsDir(record.id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "directions.json"), `${JSON.stringify(artifact, null, 2)}\n`);
  for (const name of ARTIFACT_FILES) {
    writeFileSync(join(dir, name), "{}\n");
  }
  const lines = events.map((item) => JSON.stringify(item)).join("\n");
  writeFileSync(store.eventsFile(record.id), lines.length > 0 ? `${lines}\n` : "");
}

function planningFixture(): RiskPlanResult {
  return {
    version: 1,
    arm: "white-box",
    model: "opencode/deepseek-v4.1-flash",
    kind: "commit",
    revision: "abc1234",
    base: null,
    changedFiles: ["app.py"],
    allowedFilesCount: 4,
    maxDirections: 2,
    durationMs: 1_200,
    promptChars: 900,
    rawText: null,
    directions: [riskDirection()],
    dropped: [{ index: 2, reason: "duplicate risk hypothesis" }],
    error: null,
    usage: {
      inputTokens: 400,
      outputTokens: 120,
      totalTokens: 520,
      costUsd: null,
      estimated: false,
    },
  };
}

function verificationFixture(): NonNullable<SessionRecord["verification"]> {
  return {
    kind: "commit",
    requestedRevision: null,
    revision: "abc1234",
    base: null,
    freshTargets: false,
    resetPolicy: "fresh",
    mode: null,
    discoveryArms: ["black-box", "white-box"],
    driverConfig: {
      browser: { driver: "playwright", engine: "chromium" },
      shell: { driver: "target-exec", enabled: null },
      faults: { plan: null },
    },
  };
}

function whiteEvents(now: number): SessionEvent[] {
  const step = (seq: number, ts: number, tool: string, summary: string): SessionEvent =>
    event(seq, ts, "step", { seq, tool, ok: true, summary });
  const source = (seq: number, ts: number): SessionEvent =>
    event(seq, ts, "source", { path: "app.py", ok: true, startLine: 1, endLine: 2 });
  return [
    step(1, now - 18_000, "navigate", "Opened bookmarks"),
    step(2, now - 16_000, "click", "Opened new form"),
    step(3, now - 14_000, "type", "Typed bookmark"),
    source(4, now - 12_000),
    source(5, now - 11_000),
    event(6, now - 10_000, "shell", { callId: "shell-1", ok: true, command: "true", exitCode: 0 }),
  ];
}

function blackEvents(now: number): SessionEvent[] {
  return [
    event(1, now - 23_000, "step", { seq: 1, tool: "navigate", ok: true, summary: "Opened app" }),
    event(2, now - 20_000, "step", { seq: 2, tool: "click", ok: true, summary: "Clicked flow" }),
  ];
}

function whiteFinding(): SessionRecord["findings"][number] {
  return {
    id: "finding-1",
    title: "New bookmark is not saved",
    severity: "major",
    steps: "1. Open new bookmark form\n2. submit",
    expected: "Bookmark persists",
    actual: "Bookmark missing after reload",
  };
}

function whiteReferee(): NonNullable<SessionRecord["referee"]> {
  return {
    version: 2,
    ledgerVersion: 1,
    mode: "verified",
    verdict: "failed",
    summary: "One confirmed finding.",
    claims: [],
    candidates: [{
      candidateId: "cand-1",
      title: "New bookmark is not saved",
      severity: "major",
      outcome: "confirmed",
      attempts: 2,
      reproduced: 2,
      deterministic: true,
      reason: "oracle matched both fresh replays",
    }],
    confirmedFindings: 1,
    unverifiedFindings: 0,
    disprovedCandidates: 0,
    rejectedCandidates: 0,
    detectorIssues: 0,
    coverageMet: true,
    budgetExhausted: false,
    deadlineReached: false,
    runtimeBlocked: false,
  };
}

function whiteRecord(
  repo: string,
  targetId: string,
  now: number,
  risk: PlannedDirection,
): SessionRecord {
  return baseRecord({
    id: "s-uiwb-12345678",
    targetId,
    targetName: "A Fixture Repo",
    source: {
      repoRoot: repo,
      branch: "feature/bookmarks",
      revision: "abc1234",
      baseBranch: "main",
      changedFiles: ["app.py"],
      diffStat: " app.py | 2 +-",
      diff: "-    return True\n+    return False",
      dirty: false,
      truncated: false,
    },
    direction: risk.label,
    directionId: risk.id,
    arm: "white-box",
    directionBudget: risk.budget,
    verification: verificationFixture(),
    verdict: "failed",
    summary: "Found a reproducible bookmark save defect.",
    findings: [whiteFinding()],
    referee: whiteReferee(),
    startedAt: now - 20_000,
    finishedAt: now - 1_000,
    durationMs: 19_000,
    stepCount: 6,
    artifacts: {
      video: null,
      trace: null,
      telemetry: null,
      scenario: "scenario.json",
      plan: "plan.json",
      report: "report.json",
      states: "states.json",
      coverage: "coverage.json",
      discovery: "discovery.json",
      directions: "directions.json",
    },
    usage: {
      inputTokens: 1_000,
      outputTokens: 500,
      totalTokens: 1_500,
      costUsd: 0.01,
      estimated: false,
      steps: 6,
    },
  });
}

function blackRecord(
  targetId: string,
  now: number,
  black: PlannedDirection,
): SessionRecord {
  return baseRecord({
    id: "s-uibb-12345678",
    targetId,
    targetName: "A Fixture Repo",
    direction: black.label,
    directionId: black.id,
    arm: "black-box",
    directionBudget: black.budget,
    verification: { ...verificationFixture(), discoveryArms: ["black-box"] },
    startedAt: now - 25_000,
    finishedAt: now - 10_000,
    durationMs: 15_000,
    artifacts: { video: null, trace: null, telemetry: null, directions: "directions.json" },
  });
}

function seedFixtures(
  store: SessionStore,
  repo: string,
  targetId: string,
): { readonly whiteId: string; readonly blackId: string; readonly groupId: string } {
  const risk = riskDirection();
  const black = blackBoxDirection();
  const now = Date.now();
  const white = whiteRecord(repo, targetId, now, risk);
  const blackSession = blackRecord(targetId, now, black);
  seedSession(
    store,
    white,
    directionsArtifact(risk, [black, risk], planningFixture()),
    whiteEvents(now),
  );
  seedSession(store, blackSession, directionsArtifact(black, [black], null), blackEvents(now));
  return {
    whiteId: white.id,
    blackId: blackSession.id,
    groupId: "g-ui-12345678",
  };
}

async function overflowPx(page: Page): Promise<number> {
  return page.evaluate(() => {
    const width = Math.max(document.body.scrollWidth, document.documentElement.scrollWidth);
    return Math.max(0, width - window.innerWidth);
  });
}

interface UiHarness {
  readonly baseUrl: string;
  readonly ids: ReturnType<typeof seedFixtures>;
  readonly browser: Browser;
  readonly page: Page;
  readonly errors: string[];
  readonly stop: () => Promise<void>;
}

async function startHarness(): Promise<UiHarness> {
  const repo = fixtureRepo();
  const targets = new TargetStore(join(root, "targets.json"));
  const store = new SessionStore(join(root, "sessions"));
  const target = targets.create({
    name: "A Fixture Repo",
    url: "http://127.0.0.1:4174/books/",
    repoRoot: repo,
  });
  targets.create({ name: "B No Repo", url: "http://127.0.0.1:4174/" });
  const catalog = fakeCatalog();
  process.env["REPLAY_WEB_SETTINGS_FILE"] = join(root, "settings.json");
  const manager = new SessionManager(store, { targets, catalog, riskPlanner: fakeRiskPlanner() });
  const webDist = join(import.meta.dir, "..", "web", "dist");
  const handler = createHandler({ store, targets, catalog, manager, webDist });
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: handler });
  const ids = seedFixtures(store, repo, target.id);
  const browser = await chromium.launch({
    executablePath: chromiumStatus().executablePath,
    headless: true,
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") {
      errors.push(message.text());
    }
  });
  page.on("pageerror", (error) => errors.push(error.message));
  return {
    baseUrl: `http://127.0.0.1:${server.port}`,
    ids,
    browser,
    page,
    errors,
    stop: async () => {
      await browser.close();
      server.stop(true);
      delete process.env["REPLAY_WEB_SETTINGS_FILE"];
    },
  };
}

if (!chromiumAvailable) {
  describe("arms UI browser verification", () => {
    test.skip("Chromium is not installed", () => {});
  });
} else {
  describe("arms UI browser verification", () => {
    let harness: UiHarness;

    beforeAll(async () => {
      mkdirSync(screenshotDir, { recursive: true });
      harness = await startHarness();
    });

    afterAll(async () => {
      await harness.stop();
      rmSync(root, { recursive: true, force: true });
    });

    test("plan preview renders arm board, hypotheses and dropped directions", async () => {
      const { page, baseUrl, errors } = harness;
      errors.length = 0;
      await page.goto(`${baseUrl}/`);
      await page.selectOption("#verification-kind", "commit");
      await page.selectOption("#run-directions", "2");
      await page.selectOption("#run-arms", "both");
      await page.getByRole("button", { name: "Preview plan" }).click();
      const preview = page
        .locator('[data-slot="card"]')
        .filter({ hasText: "Plan preview" })
        .first();
      await preview.waitFor({ state: "visible", timeout: 15_000 });
      const previewText = await preview.innerText();
      expect(previewText).toContain("black-box");
      expect(previewText).toContain("white-box");
      expect(previewText).toContain("Primary flows");
      expect(previewText).toContain("Bookmark save regression");
      expect(previewText).toContain("Submitting a new bookmark does not save it");
      expect(previewText).toContain("app.py");
      expect(previewText).toContain("Dropped planner directions (1)");
      expect(previewText).toContain("preview only");
      await preview.getByText("Dropped planner directions (1)").click();
      expect(await preview.innerText()).toContain("duplicate risk hypothesis");
      await page.getByRole("button", { name: "Close plan preview" }).click();
      expect(await preview.isVisible()).toBe(false);
      expect(errors).toEqual([]);
    });

    test("white-box session direction card shows risk and budget details", async () => {
      const { page, baseUrl, ids, errors } = harness;
      errors.length = 0;
      await page.goto(`${baseUrl}/sessions/${ids.whiteId}`);
      await page.getByText("Submitting a new bookmark does not save it").waitFor();
      const directionCard = page.locator('[data-slot="card"]').filter({
        hasText: "Bookmark save regression",
      }).filter({ hasText: "Risk hypotheses" }).first();
      const text = await directionCard.innerText();
      expect(text).toContain("white-box");
      expect(text).toContain("code risk");
      expect(text).toContain("Created bookmark appears in the list after reload");
      expect(text).toContain("3 / 18");
      expect(text).toContain("2 / 5");
      expect(text).toContain("1 / 8");
      expect(text).toContain("Risk planner: 1 direction");
      expect(text).toContain("520 tokens");
      expect(await page.locator('a:has-text("directions.json")').count()).toBeGreaterThan(0);
      await page.getByText("Other directions in this group (1)").click();
      expect(await page.getByText("Primary flows").count()).toBeGreaterThan(0);
      expect(errors).toEqual([]);
    });

    test("black-box session explains withheld source context", async () => {
      const { page, baseUrl, ids, errors } = harness;
      errors.length = 0;
      await page.goto(`${baseUrl}/sessions/${ids.blackId}`);
      await page.getByText("Source withheld", { exact: false }).waitFor();
      expect(await page.getByText("Branch verification").count()).toBe(0);
      const blackCard = page.locator('[data-slot="card"]').filter({
        hasText: "Source withheld",
      }).first();
      const text = await blackCard.innerText();
      expect(text).toContain("withheld");
      expect(text).toContain("black-box");
      expect(errors).toEqual([]);
    });

    test("compare page summarizes arms and badges direction cards", async () => {
      const { page, baseUrl, ids, errors } = harness;
      errors.length = 0;
      await page.goto(`${baseUrl}/compare/${ids.groupId}`);
      await page.getByText("Arms in this group").waitFor();
      const text = await page.locator("body").innerText();
      expect(text).toContain("Compare arms and directions");
      expect(text).toContain("black-box");
      expect(text).toContain("white-box");
      expect(text).toContain("Confirmed");
      expect(text).toContain("1,500");
      expect(errors).toEqual([]);
    });

    test("sessions page filters by arm and clears filters", async () => {
      const { page, baseUrl, errors } = harness;
      errors.length = 0;
      await page.goto(`${baseUrl}/sessions`);
      await page.getByText("2 of 2 sessions").waitFor();
      await page.getByRole("button", { name: "All arms" }).click();
      await page.getByRole("menuitemradio", { name: "White-box" }).click();
      await page.getByText("1 of 2 sessions").waitFor();
      const body = await page.locator("body").innerText();
      expect(body).toContain("Verify the bookmark feature branch.");
      expect(body).toContain("White-box");
      expect(body).not.toContain("Primary flows");
      await page.getByRole("button", { name: "Clear filters" }).click();
      await page.getByText("2 of 2 sessions").waitFor();
      expect(errors).toEqual([]);
    });

    test("agent, session and compare pages fit desktop, tablet and mobile", async () => {
      const { page, baseUrl, ids, errors } = harness;
      errors.length = 0;
      const sizes = [
        { name: "desktop", width: 1440, height: 1000 },
        { name: "tablet", width: 1024, height: 768 },
        { name: "mobile", width: 390, height: 844 },
      ] as const;
      for (const size of sizes) {
        await page.setViewportSize({ width: size.width, height: size.height });
        await page.goto(`${baseUrl}/`);
        await page.selectOption("#verification-kind", "commit");
        await page.selectOption("#run-directions", "2");
        await page.selectOption("#run-arms", "both");
        await page.getByRole("button", { name: "Preview plan" }).click();
        await page.getByText("Plan preview").waitFor({ timeout: 15_000 });
        expect(await overflowPx(page)).toBeLessThanOrEqual(2);
        await page.screenshot({
          path: join(screenshotDir, `${size.name}-agent.png`),
          fullPage: true,
        });
        await page.goto(`${baseUrl}/sessions/${ids.whiteId}`);
        await page.getByText("Bookmark save regression").first().waitFor({ timeout: 15_000 });
        expect(await overflowPx(page)).toBeLessThanOrEqual(2);
        await page.screenshot({
          path: join(screenshotDir, `${size.name}-session.png`),
          fullPage: true,
        });
        await page.goto(`${baseUrl}/compare/${ids.groupId}`);
        await page.getByText("Arms in this group").waitFor({ timeout: 15_000 });
        expect(await overflowPx(page)).toBeLessThanOrEqual(2);
        await page.screenshot({
          path: join(screenshotDir, `${size.name}-compare.png`),
          fullPage: true,
        });
      }
      expect(errors).toEqual([]);
    });
  });
}
