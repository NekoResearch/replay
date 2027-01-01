import { describe, expect, test } from "bun:test";
import {
  addCharters,
  addSuspicion,
  CHARTERS_QUEUED_MAX,
  createNotebook,
  finishCharter,
  interruptCharter,
  nextCharter,
  nextSuspicion,
  recordReproduction,
  recoverNotebook,
  renderNotebook,
  startCharter,
  type CharterDraft,
  type Notebook,
  type SuspicionDraft,
} from "../src/qa/notebook.ts";
import { buildReport, regressionsFrom } from "../src/qa/report.ts";
import { candidateReport, sessionVerdict } from "../src/server/session-run.ts";

const charter = (mission: string, modifies: string[] = []): CharterDraft => ({
  area: "Items", mission, scenarios: ["add two items and compare the total"],
  risks: [], startPath: "/", modifies,
});

const suspicion = (
  title: string,
  severity: SuspicionDraft["severity"] = "major",
): SuspicionDraft => ({
  title, severity, expected: "2", actual: "1", steps: ["Add two items"], startPath: "/",
});

const verdict = (outcome: "confirmed" | "not_a_bug" | "blocked") => ({
  outcome, reason: "seen", steps: ["Open /", "Add twice"], evidence: ["jobs/S1/1.jpg"],
  scenario: [{ driver: "browser" as const, action: "navigate", args: { url: "/" }, evidence: [] }],
  oracle: { kind: "text_present" as const, text: "Total 1" },
});

function withCharters(...drafts: CharterDraft[]): Notebook {
  return addCharters(createNotebook(), drafts, "survey").notebook;
}

describe("charters", () => {
  test("drops reworded duplicates and bounds the queue", () => {
    const { added } = addCharters(
      withCharters(charter("Check totals")), [charter("check  TOTALS!"), charter("New")], "replan",
    );
    expect(added.map((item) => item.id)).toEqual(["C2"]);
    const many = Array.from({ length: 40 }, (_, index) => charter(`Mission ${index}`));
    expect(withCharters(...many).charters.length).toBe(CHARTERS_QUEUED_MAX);
  });

  test("does not run two charters that change the same shared thing", () => {
    const start = withCharters(
      charter("A", ["Account settings"]), charter("B", ["account settings"]), charter("C"),
    );
    const running = startCharter(start, "C1");
    expect(nextCharter(running)?.id).toBe("C3");
    expect(nextCharter(finishCharter(running, "C1", "ok"))?.id).toBe("C2");
  });

  test("retries an interrupted charter once", () => {
    const first = interruptCharter(startCharter(withCharters(charter("A")), "C1"), "C1", "crash");
    expect(first.charters[0]?.status).toBe("queued");
    const second = interruptCharter(startCharter(first, "C1"), "C1", "crash");
    expect(second.charters[0]?.status).toBe("interrupted");
    expect(nextCharter(second)).toBeNull();
  });

  test("a restart requeues running charters without using up the retry", () => {
    const recovered = recoverNotebook(startCharter(withCharters(charter("A")), "C1"));
    expect(recovered.charters[0]).toMatchObject({ status: "queued", attempts: 0 });
  });
});

describe("suspicions", () => {
  const start = withCharters(charter("A"));

  test("orders by severity and skips the ones in flight", () => {
    const one = addSuspicion(start, "C1", suspicion("minor", "minor"), []).notebook;
    const two = addSuspicion(one, "C1", suspicion("blocker", "blocker"), []).notebook;
    expect(nextSuspicion(two, new Set())?.id).toBe("S2");
    expect(nextSuspicion(two, new Set(["S2"]))?.id).toBe("S1");
  });

  test("returns the existing suspicion for the same title", () => {
    const one = addSuspicion(start, "C1", suspicion("Total is wrong"), []).notebook;
    const again = addSuspicion(one, "C1", suspicion("total is wrong."), []);
    expect(again.duplicate).toBe(true);
    expect(again.notebook.suspicions.length).toBe(1);
  });

  test("a judged suspicion cannot be judged again", () => {
    const one = addSuspicion(start, "C1", suspicion("A"), []).notebook;
    const judged = recordReproduction(one, "S1", verdict("confirmed"));
    expect(() => recordReproduction(judged, "S1", verdict("blocked"))).toThrow("only once");
    expect(renderNotebook(judged)).toContain("S1 (C1, major) A: confirmed");
  });
});

describe("report", () => {
  const titles = ["Real", "Same as real", "Blocked", "Open", "Taste"];
  const filed = titles.reduce((notebook, title) =>
    addSuspicion(notebook, "C1", suspicion(title), []).notebook, withCharters(charter("A")));
  const judged = [["S1", "confirmed"], ["S2", "blocked"], ["S3", "blocked"], ["S5", "not_a_bug"]]
    .reduce((notebook, [id, outcome]) =>
      recordReproduction(notebook, id as string, verdict(outcome as "blocked")), filed);
  const report = buildReport(judged, [["S2", "S1"], ["S1", "S9"]]);

  test("merges duplicates into the confirmed one and explains the rest", () => {
    expect(report.confirmed.map((item) => [item.title, item.occurrences])).toEqual([["Real", 2]]);
    expect(report.confirmed[0]?.steps).toBe("Open /\nAdd twice");
    expect(report.unverified.map((item) => item.title)).toEqual(["Blocked", "Open"]);
    expect(report.unverified[1]?.reason).toContain("ended before");
    expect(report.dismissed.map((item) => item.title)).toEqual(["Taste"]);
  });

  test("submits confirmed and unverified, never dismissed", () => {
    const { submitted, omitted } = candidateReport(report);
    expect(submitted.map((item) => item.status)).toEqual(["confirmed", "unverified", "unverified"]);
    expect(submitted[1]?.limitations.length).toBe(1);
    expect(omitted).toBe(0);
  });

  test("saves a regression only for confirmed findings with a check", () => {
    const saved = regressionsFrom(judged, "s-abcd-12345678", null);
    expect(saved.map((item) => item.title)).toEqual(["Real"]);
  });

  test("a session passes only when checks ran and nothing is open", () => {
    const empty = buildReport(createNotebook(), []);
    expect(sessionVerdict(empty, null, "completed")).toBe("inconclusive");
    expect(sessionVerdict(empty, { verdict: "passed" } as never, "completed")).toBe("passed");
    expect(sessionVerdict(empty, { verdict: "passed" } as never, "budget")).toBe("inconclusive");
    expect(sessionVerdict(empty, null, "target_unavailable")).toBe("blocked");
    expect(sessionVerdict(report, { verdict: "passed" } as never, "completed")).toBe("failed");
  });
});
