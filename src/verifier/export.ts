import { assert } from "../manifest.ts";
import type { RegressionScenario } from "./regressions.ts";

export const EXPORT_CHARS_MAX = 500_000;

function embeddedJson(scenarios: readonly RegressionScenario[]): string {
  const json = JSON.stringify(scenarios);
  const literal = JSON.stringify(json);
  assert(literal.length >= json.length, "embedded literal must contain scenario JSON");
  assert(literal.length <= EXPORT_CHARS_MAX, "scenario export payload must stay bounded");
  return literal;
}

export function renderPlaywrightExport(scenarios: readonly RegressionScenario[]): string {
  assert(Array.isArray(scenarios), "playwright export needs scenarios");
  const literal = embeddedJson(scenarios);
  const lines = [
    'import { test, expect } from "@playwright/test";',
    "",
    `const REPLAY_SCENARIOS_JSON = ${literal};`,
    "",
    "type ReplayStep = { driver: string; action: string; args: Record<string, unknown>; " +
      "evidence: string[] };",
    "type ReplayScenario = { id: string; title: string; steps: ReplayStep[]; " +
      "oracle: Record<string, unknown> };",
    "",
    "const scenarios = JSON.parse(REPLAY_SCENARIOS_JSON) as ReplayScenario[];",
    "",
    'test.describe("Replay regressions", () => {',
    "  for (const scenario of scenarios) {",
    "    test(`${scenario.id}: ${scenario.title}`, async ({ page, baseURL }) => {",
    "      const target = baseURL ?? process.env.REPLAY_TARGET_URL;",
    "      expect(target).toBeTruthy();",
    "      if (!target) return;",
    "      await page.goto(target);",
    "      for (const step of scenario.steps) {",
    '        if (step.driver !== "browser") test.skip(true, "shell step requires Replay");',
    "        const args = step.args;",
    '        if (step.action === "navigate") await page.goto(new URL(' +
      'String(args["url"]), target).toString());',
    '        if (step.action === "click") await page.locator(' +
      '`[data-replay-ref="${String(args["ref"])}"]`).click();',
    '        if (step.action === "type") await page.locator(' +
      '`[data-replay-ref="${String(args["ref"])}"]`).fill(String(args["text"] ?? ""));',
    '        if (step.action === "press") await page.keyboard.press(String(args["key"]));',
    '        if (step.action === "back") await page.goBack();',
    '        if (step.action === "scroll") await page.mouse.wheel(' +
      '0, Number(args["amount"] ?? 600));',
    '        if (step.action === "resize") await page.setViewportSize({' +
      'width: Number(args["width"]), height: Number(args["height"])});',
    "      }",
    "      const oracle = scenario.oracle;",
    '      if (oracle["kind"] === "invariant_expression") ' +
      'test.skip(true, "invariant_expression oracle requires Replay");',
    '      if (oracle["kind"] === "text_present") await expect(page.locator("body"))' +
      '.toContainText(String(oracle["text"]));',
    '      if (oracle["kind"] === "text_absent") await expect(page.locator("body"))' +
      '.not.toContainText(String(oracle["text"]));',
    '      if (oracle["kind"] === "url_contains") await expect(page)' +
      '.toHaveURL(new RegExp(String(oracle["text"])));',
    '      if (oracle["kind"] === "url_absent") await expect(page)' +
      '.not.toHaveURL(new RegExp(String(oracle["text"])));',
    "    });",
    "  }",
    "});",
    "",
  ];
  const text = lines.join("\n");
  assert(text.length <= EXPORT_CHARS_MAX, "playwright export must stay bounded");
  assert(text.includes("REPLAY_SCENARIOS_JSON"), "playwright export must embed scenarios");
  return text;
}

export function renderPytestExport(scenarios: readonly RegressionScenario[]): string {
  assert(Array.isArray(scenarios), "pytest export needs scenarios");
  const literal = embeddedJson(scenarios);
  const lines = [
    "import json",
    "import os",
    "import pytest",
    "from playwright.sync_api import sync_playwright",
    "",
    `REPLAY_SCENARIOS_JSON = ${literal}`,
    "SCENARIOS = json.loads(REPLAY_SCENARIOS_JSON)",
    "",
    "",
    "@pytest.mark.parametrize('scenario', SCENARIOS, ids=[s['id'] for s in SCENARIOS])",
    "def test_replay_regression(scenario):",
    "    target = os.environ.get('REPLAY_TARGET_URL') or 'http://127.0.0.1:4174/'",
    "    with sync_playwright() as playwright:",
    "        browser = playwright.chromium.launch(headless=True)",
    "        page = browser.new_page()",
    "        page.goto(target)",
    "        for step in scenario['steps']:",
    "            if step['driver'] != 'browser':",
    "                pytest.skip('shell step requires Replay')",
    "            args = step['args']",
    "            if step['action'] == 'navigate':",
    "                page.goto(target.rstrip('/') + str(args['url']))",
    "            elif step['action'] == 'click':",
    "                page.locator(f'[data-replay-ref=\"{args[\"ref\"]}\"]').click()",
    "            elif step['action'] == 'type':",
    "                page.locator(" +
      "f'[data-replay-ref=\"{args[\"ref\"]}\"]').fill(str(args.get('text', '')))",
    "            elif step['action'] == 'press':",
    "                page.keyboard.press(str(args['key']))",
    "            elif step['action'] == 'back':",
    "                page.go_back()",
    "            elif step['action'] == 'scroll':",
    "                page.mouse.wheel(0, int(args.get('amount', 600)))",
    "            elif step['action'] == 'resize':",
    "                page.set_viewport_size({'width': int(args['width']), " +
      "'height': int(args['height'])})",
    "        oracle = scenario['oracle']",
    "        if oracle['kind'] == 'invariant_expression':",
    "            pytest.skip('invariant_expression oracle requires Replay')",
    "        body = page.locator('body').inner_text()",
    "        if oracle['kind'] == 'text_present':",
    "            assert str(oracle['text']) in body",
    "        elif oracle['kind'] == 'text_absent':",
    "            assert str(oracle['text']) not in body",
    "        elif oracle['kind'] == 'url_contains':",
    "            assert str(oracle['text']) in page.url",
    "        elif oracle['kind'] == 'url_absent':",
    "            assert str(oracle['text']) not in page.url",
    "        browser.close()",
    "",
  ];
  const text = lines.join("\n");
  assert(text.length <= EXPORT_CHARS_MAX, "pytest export must stay bounded");
  assert(text.includes("REPLAY_SCENARIOS_JSON"), "pytest export must embed scenarios");
  return text;
}
