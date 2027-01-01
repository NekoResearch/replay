import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { acquireBrowser, closeSharedBrowsers } from "../src/server/browser-pool.ts";
import { renderPlaywrightExport, renderPytestExport } from "../src/verifier/export.ts";
import { createRegressionScenario } from "../src/verifier/regressions.ts";

type Exported = (context: { page: Page; baseURL: string }) => Promise<void>;

let root = "";
let server: ReturnType<typeof Bun.serve>;
let fixed = false;

const scenario = createRegressionScenario({
  title: "Adding an item shows an error",
  severity: "major",
  expected: "the item is added",
  actual: "an error appears",
  steps: [
    { driver: "browser", action: "type", args: {
      targetRole: "textbox", targetLabel: "Item", text: "Milk",
    }, evidence: [] },
    { driver: "browser", action: "click", args: { ref: "e2" }, evidence: [] },
  ],
  oracle: { kind: "text_present", text: "Something broke" },
  sourceSessionId: "s-export-12345678",
  lastRevision: null,
});

const SHIM = `
export const tests = [];
export const test = (name, body) => tests.push(body);
test.skip = (skip, reason) => { if (skip) throw new Error("skipped: " + reason); };
export const expect = (value) => ({
  not: {
    toBe: (other) => { if (value === other) throw new Error("must differ"); },
    toContainText: async (text) => {
      if ((await value.innerText()).includes(text)) throw new Error("bug present: " + text);
    },
  },
});
`;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "replay-export-"));
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => new Response(
      `<!doctype html><input aria-label="Item"><button onclick="out.textContent=
      '${fixed ? "Added" : "Something broke"}'">Add</button><p id="out"></p>`,
      { headers: { "content-type": "text/html" } },
    ),
  });
});

afterAll(async () => {
  await closeSharedBrowsers();
  await server.stop(true);
  rmSync(root, { recursive: true, force: true });
});

test("the exported Playwright spec fails while the bug exists and passes once fixed", async () => {
  writeFileSync(join(root, "shim.ts"), SHIM);
  const file = join(root, "export.ts");
  const source = renderPlaywrightExport([scenario]).replace("@playwright/test", "./shim.ts");
  writeFileSync(file, source.replace("type Locator, type Page", "tests")
    .replace(/: Locator|<Page\[.*?\]>|as Parameters<.*?>\[0\]/g, "")
    .concat("\nexport { tests };\n"));
  const loaded = await import(file) as { readonly tests: readonly Exported[] };
  const run = loaded.tests[0];
  if (run === undefined) throw new Error("the export must register a test");
  const browser = await acquireBrowser("chromium");
  const baseURL = `http://127.0.0.1:${server.port}/`;
  const attempt = async (): Promise<void> => {
    const page = await browser.newPage();
    await run({ page, baseURL }).finally(() => page.close());
  };
  await expect(attempt()).rejects.toThrow("bug present");
  fixed = true;
  await attempt();
}, 30_000);

test("the exported pytest file compiles and embeds the scenario", () => {
  const file = join(root, "export.py");
  writeFileSync(file, renderPytestExport([scenario]));
  const compiled = Bun.spawnSync(["python3", "-m", "py_compile", file]);
  expect(compiled.exitCode).toBe(0);
  expect(readFileSync(file, "utf8")).toContain(scenario.id);
});
