import { assert } from "../manifest.ts";
import { INTERACTIVE_SELECTOR } from "../server/browser-elements.ts";
import type { RegressionScenario } from "./regressions.ts";

export const EXPORT_CHARS_MAX = 1_500_000;

function embeddedJson(scenarios: readonly RegressionScenario[]): string {
  const json = JSON.stringify(scenarios);
  const literal = JSON.stringify(json);
  assert(literal.length >= json.length, "embedded literal must contain scenario JSON");
  assert(literal.length <= EXPORT_CHARS_MAX, "scenario export payload must stay bounded");
  return literal;
}

const PLAYWRIGHT_BODY = String.raw`
const SELECTOR = __SELECTOR__;

function locate(page: Page, args: Record<string, any>): Locator {
  if (typeof args.targetRole === "string") {
    const index = Number(args.targetIndex ?? 0);
    if (args.targetRole === "generic") {
      return page.getByText(args.targetLabel, { exact: true }).nth(index);
    }
    const role = args.targetRole as Parameters<Page["getByRole"]>[0];
    const options = args.targetLabel ? { name: args.targetLabel, exact: true } : {};
    return page.getByRole(role, options).nth(index);
  }
  const position = Number(/(\d+)$/.exec(String(args.ref))?.[1] ?? "1");
  return page.locator(SELECTOR).filter({ visible: true }).nth(position - 1);
}

const ACTIONS: Record<string, (page: Page, args: Record<string, any>, target: string) => any> = {
  navigate: (page, args, target) => page.goto(new URL(args.url, target).toString()),
  click: (page, args) => locate(page, args).click({
    button: args.button ?? "left", clickCount: args.count ?? 1,
  }),
  hover: (page, args) => locate(page, args).hover(),
  type: async (page, args) => {
    await locate(page, args).fill(args.text);
    if (args.submit) await page.keyboard.press("Enter");
  },
  select: (page, args) => locate(page, args).selectOption({ label: args.value }),
  press: (page, args) => page.keyboard.press(args.key),
  back: (page) => page.goBack(),
  forward: (page) => page.goForward(),
  reload: (page) => page.reload(),
  resize: (page, args) => page.setViewportSize({ width: args.width, height: args.height }),
  scroll: (page, args) => page.mouse.wheel(0, (args.direction === "up" ? -1 : 1) * 600),
  wait: (page, args) => page.waitForTimeout(Number(args.ms ?? 1000)),
  snapshot: async () => undefined,
};

const ABSENCE: Record<string, (page: Page, text: string) => Promise<void>> = {
  text_present: (page, text) => expect(page.locator("body")).not.toContainText(text),
  text_absent: (page, text) => expect(page.locator("body")).toContainText(text),
  url_contains: async (page, text) => expect(page.url()).not.toContain(text),
  url_absent: async (page, text) => expect(page.url()).toContain(text),
};

for (const scenario of JSON.parse(REPLAY_SCENARIOS_JSON)) {
  test(scenario.id + ": " + scenario.title, async ({ page, baseURL }) => {
    const target = baseURL ?? process.env.REPLAY_TARGET_URL ?? "";
    expect(target, "set baseURL or REPLAY_TARGET_URL").not.toBe("");
    const absence = ABSENCE[scenario.oracle.kind];
    const steps = scenario.steps.filter((step: any) => step.ok !== false);
    const portable = steps.every((step: any) => step.driver === "browser" && ACTIONS[step.action]);
    test.skip(!portable || !absence, "this scenario needs replay check");
    await page.goto(target);
    for (const step of steps) await ACTIONS[step.action]!(page, step.args, target);
    await absence!(page, scenario.oracle.text);
  });
}
`;

const PYTEST_BODY = String.raw`
SELECTOR = __SELECTOR__


def locate(page, args):
    if "targetRole" in args:
        index = int(args.get("targetIndex", 0))
        label = args.get("targetLabel", "")
        if args["targetRole"] == "generic":
            return page.get_by_text(label, exact=True).nth(index)
        options = {"name": label, "exact": True} if label else {}
        return page.get_by_role(args["targetRole"], **options).nth(index)
    position = int(re.search(r"(\d+)$", args["ref"]).group(1))
    return page.locator(SELECTOR).filter(visible=True).nth(position - 1)


def type_text(page, args):
    locate(page, args).fill(args["text"])
    if args.get("submit"):
        page.keyboard.press("Enter")


ACTIONS = {
    "navigate": lambda page, args: page.goto(urljoin(TARGET, args["url"])),
    "click": lambda page, args: locate(page, args).click(
        button=args.get("button", "left"), click_count=args.get("count", 1)),
    "hover": lambda page, args: locate(page, args).hover(),
    "type": type_text,
    "select": lambda page, args: locate(page, args).select_option(label=args["value"]),
    "press": lambda page, args: page.keyboard.press(args["key"]),
    "back": lambda page, args: page.go_back(),
    "forward": lambda page, args: page.go_forward(),
    "reload": lambda page, args: page.reload(),
    "resize": lambda page, args: page.set_viewport_size(
        {"width": args["width"], "height": args["height"]}),
    "scroll": lambda page, args: page.mouse.wheel(0, -600 if args["direction"] == "up" else 600),
    "wait": lambda page, args: page.wait_for_timeout(args.get("ms", 1000)),
    "snapshot": lambda page, args: None,
}

ABSENCE = {
    "text_present": lambda page, text: expect(page.locator("body")).not_to_contain_text(text),
    "text_absent": lambda page, text: expect(page.locator("body")).to_contain_text(text),
    "url_contains": lambda page, text: expect(page).not_to_have_url(re.compile(re.escape(text))),
    "url_absent": lambda page, text: expect(page).to_have_url(re.compile(re.escape(text))),
}


@pytest.mark.parametrize("scenario", SCENARIOS, ids=[item["id"] for item in SCENARIOS])
def test_replay_regression(scenario):
    absence = ABSENCE.get(scenario["oracle"]["kind"])
    steps = [step for step in scenario["steps"] if step.get("ok", True)]
    portable = all(step["driver"] == "browser" and step["action"] in ACTIONS for step in steps)
    if absence is None or not portable:
        pytest.skip("this scenario needs replay check")
    with sync_playwright() as playwright:
        page = playwright.chromium.launch().new_page()
        page.goto(TARGET)
        for step in steps:
            ACTIONS[step["action"]](page, step["args"])
        absence(page, scenario["oracle"]["text"])
`;

export function renderPlaywrightExport(scenarios: readonly RegressionScenario[]): string {
  const text = [
    'import { test, expect, type Locator, type Page } from "@playwright/test";',
    "",
    `const REPLAY_SCENARIOS_JSON = ${embeddedJson(scenarios)};`,
    PLAYWRIGHT_BODY.replace("__SELECTOR__", () => JSON.stringify(INTERACTIVE_SELECTOR)),
  ].join("\n");
  assert(text.includes("REPLAY_SCENARIOS_JSON"), "playwright export must embed scenarios");
  assert(!text.includes("__SELECTOR__"), "playwright export must embed the selector");
  return text;
}

export function renderPytestExport(scenarios: readonly RegressionScenario[]): string {
  const text = [
    "import json",
    "import os",
    "import re",
    "from urllib.parse import urljoin",
    "",
    "import pytest",
    "from playwright.sync_api import expect, sync_playwright",
    "",
    'TARGET = os.environ.get("REPLAY_TARGET_URL", "http://127.0.0.1:4174/")',
    `SCENARIOS = json.loads(${embeddedJson(scenarios)})`,
    PYTEST_BODY.replace("__SELECTOR__", () => JSON.stringify(INTERACTIVE_SELECTOR)),
  ].join("\n");
  assert(text.includes("SCENARIOS = json.loads"), "pytest export must embed scenarios");
  assert(!text.includes("__SELECTOR__"), "pytest export must embed the selector");
  return text;
}
