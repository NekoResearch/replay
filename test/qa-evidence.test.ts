import { describe, expect, test } from "bun:test";
import { provenOutputCheck, type SeenOutput } from "../src/qa/output-check.ts";
import { LoginWatch } from "../src/qa/login-watch.ts";
import { pageCheckProblem } from "../src/qa/page-check.ts";
import { pageWords, quoteProblem } from "../src/qa/quote.ts";

const page = pageWords({
  url: "http://app.test/hidden-path-of-the-app", title: "Shop",
  tree: '- button "Save" [ref=e12]\n- img "Totals are capped at one" [ref=e13]',
  text: "Save\nArchived items are not counted here\n归档的项目不计入总数",
  viewport: { width: 1, height: 1 },
});
const claim = "Total is wrong. Archived items are not counted in the total 1";

describe("a quote that shows intent", () => {
  for (const quote of ["Totals are capped at one", "items are not counted here", "不计入总数"]) {
    test(`accepts "${quote}"`, () => expect(quoteProblem(quote, [page], claim, [])).toBeNull());
  }

  for (const [quote, problem] of [
    ["Save", "too short"], ["e12", "too short"], ["...", "too short"],
    ["untrusted content of the application", "not in anything"],
    ["hidden path of the app", "not in anything"], ["button Save ref e12", "not in anything"],
    ["Archived items are not counted", "already in the claim"],
  ] as const) {
    test(`refuses "${quote}"`, () =>
      expect(quoteProblem(quote, [page], claim, [])).toContain(problem));
  }

  test("refuses words that the tester typed", () => {
    const typed = ["echo 'Totals are capped at one'"];
    expect(quoteProblem("totals are capped", [page], claim, typed)).toContain("you typed");
  });
});

describe("a check of a command's output", () => {
  const command = "tool write a hello && cat a";
  const seen: SeenOutput = {
    kind: "command", command, service: null, exitCode: 0, text: "wrong\n",
  };
  const step = (text: string) =>
    ({ driver: "shell", action: "exec", args: { command: text }, evidence: [] }) as const;
  const steps = [step("tool init"), step(command)];
  const expected = "The file holds hello";

  test("names the command and leaves it out of the steps", () => {
    expect(provenOutputCheck("output_contains", "wrong", expected, seen, steps)).toEqual({
      oracle: { kind: "shell_stdout_contains", command, text: "wrong" },
      steps: [step("tool init")],
    });
    expect(provenOutputCheck("output_absent", "hello", expected, seen, steps)?.oracle)
      .toEqual({ kind: "shell_stdout_absent", command, text: "hello" });
  });

  test("is refused when it proves nothing", () => {
    const refused = [
      provenOutputCheck("output_contains", "hello", expected, seen, steps),
      provenOutputCheck("output_absent", "wrong", expected, seen, steps),
      provenOutputCheck("output_absent", "banana", expected, seen, steps),
      provenOutputCheck("output_contains", "wrong", expected, { ...seen, exitCode: 1 }, steps),
      provenOutputCheck("output_contains", "wrong", expected, seen, [step(command), step("ls")]),
      provenOutputCheck("output_contains", "wrong", expected, null, steps),
    ];
    expect(refused).toEqual(refused.map(() => null));
  });
});

describe("a check of the final page", () => {
  const snapshot = (text: string) => ({
    url: "http://app.test/", title: "", tree: "", text, viewport: { width: 1, height: 1 },
  });
  const problemAfter = async (texts: readonly (string | null)[]) => {
    const looks: number[] = [];
    const execute = async (_: string, __: unknown, seq: number) => {
      const text = texts[looks.push(seq) - 1] ?? null;
      return { snapshot: text === null ? null : snapshot(text) } as never;
    };
    const oracle = { kind: "text_present", text: "Total 1" } as const;
    return { problem: await pageCheckProblem({ execute }, oracle, 1, 1), looks: looks.length };
  };

  test("is not lost to one page that could not be read", async () => {
    expect(await problemAfter([null, "Total 1"])).toEqual({ problem: null, looks: 2 });
    expect(await problemAfter(["Total 1"])).toEqual({ problem: null, looks: 1 });
  });

  test("gives up after four looks and says why", async () => {
    const missing = await problemAfter(["Total 2", "Total 2", "Total 2", "Total 2", "Total 1"]);
    expect(missing).toEqual({ problem: "visible page did not contain text", looks: 4 });
  });
});

describe("evidence that the survey signed in", () => {
  const cookie = (value: string) => ({
    name: "s", value, domain: "a", path: "/", expires: -1, httpOnly: true, secure: false,
    sameSite: "Lax" as const,
  });
  const run = async (
    form: readonly boolean[], cookies: readonly string[], typed = true, opensPage = false,
  ) => {
    let at = 0;
    const watch = new LoginWatch({
      hasPasswordField: async () => form[at] === true,
      storageState: async () => ({ cookies: [cookie(cookies[at] ?? "")], origins: [] }),
    });
    for (at = 0; at + 1 < form.length;) {
      await watch.beforeStep();
      at += 1;
      const last = at + 1 === form.length;
      await watch.afterStep({ typedSecret: typed && at === 1, opensPage: opensPage && last });
    }
    return watch.signedIn;
  };

  test("the form is gone and the session changed", async () => {
    expect(await run([true, true, false], ["a", "a", "b"])).toBe(true);
    expect(await run([true, false], ["a", "b"])).toBe(true);
  });

  test("anything less is not a login", async () => {
    expect(await run([true, true, true], ["a", "a", "b"])).toBe(false);
    expect(await run([true, true, false], ["a", "a", "a"])).toBe(false);
    expect(await run([true, true, false], ["a", "a", "b"], false)).toBe(false);
    expect(await run([false, false, false], ["a", "a", "b"])).toBe(false);
    expect(await run([true, true, false], ["a", "a", "b"], true, true)).toBe(false);
  });

  test("a cookie set after a rejected login is not a login", async () => {
    expect(await run([true, true, false, false], ["a", "a", "a", "b"])).toBe(false);
  });
});
