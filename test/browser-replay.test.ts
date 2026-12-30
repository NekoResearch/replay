import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrowserDriver } from "../src/server/browser.ts";
import { chromiumStatus } from "../src/server/chromium.ts";

const chromiumAvailable = chromiumStatus().installed;

describe("responsive viewport and layout observations", () => {
  test("resize updates viewport and reports overflow warnings", async () => {
    if (!chromiumAvailable) return;
    const root = mkdtempSync(join(tmpdir(), "replay-resize-"));
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response(
        "<!doctype html><title>Resize</title>" +
          "<body><div style=\"width:900px;white-space:nowrap\">" +
          "Wide label overlaps narrow viewport</div></body>",
        { headers: { "content-type": "text/html; charset=utf-8" } },
      ),
    });
    const targetUrl = `http://127.0.0.1:${server.port}/`;
    const browser = new BrowserDriver({
      targetUrl,
      sessionId: "s-resize-12345678",
      artifactsDir: join(root, "artifacts"),
      recording: "fast",
      onLog: () => {},
    });
    try {
      await browser.launch();
      const outcome = await browser.execute("resize", { width: 390, height: 844 }, 1);
      expect(outcome.ok).toBe(true);
      expect(outcome.snapshot?.viewport).toEqual({ width: 390, height: 844 });
      expect(outcome.snapshot?.layout?.some((item) => item.includes("horizontal-overflow")))
        .toBe(true);
      expect(browser.detectors().layoutIssues?.length ?? 0).toBeGreaterThan(0);
    } finally {
      await browser.close();
      server.stop(true);
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);
});

describe("semantic browser replay fallback", () => {
  test("prefers a matching recorded ref over an ambiguous semantic match", async () => {
    if (!chromiumAvailable) return;
    const root = mkdtempSync(join(tmpdir(), "replay-ref-first-"));
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response(
        "<!doctype html><title>Replay</title>" +
          "<body><button type=\"button\" onclick=\"document.body.textContent='first'\">" +
          "Edit</button><button type=\"button\" " +
          "onclick=\"document.body.textContent='second'\">Edit</button></body>",
        { headers: { "content-type": "text/html; charset=utf-8" } },
      ),
    });
    const targetUrl = `http://127.0.0.1:${server.port}/`;
    const browser = new BrowserDriver({
      targetUrl,
      sessionId: "s-ref-first-12345678",
      artifactsDir: join(root, "artifacts"),
      recording: "fast",
      onLog: () => {},
    });
    try {
      const initial = await browser.launch();
      const second = initial.elements[1];
      expect(second?.label).toBe("Edit");
      const outcome = await browser.execute(
        "click",
        {
          ref: second?.ref ?? "e2",
          targetRole: "button",
          targetLabel: second?.label ?? "Edit",
        },
        1,
      );
      expect(outcome.ok).toBe(true);
      expect(outcome.snapshot?.text ?? "").toContain("second");
    } finally {
      await browser.close();
      server.stop(true);
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  test("clicks by recorded role and label when the fresh ref is absent", async () => {
    if (!chromiumAvailable) return;
    const root = mkdtempSync(join(tmpdir(), "replay-semantic-replay-"));
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response(
        "<!doctype html><title>Replay</title>" +
          "<body><input type=\"submit\" value=\"Save\" " +
          "onclick=\"document.body.textContent='Clicked by label';return false;\">" +
          "<button type=\"button\">Other</button></body>",
        { headers: { "content-type": "text/html; charset=utf-8" } },
      ),
    });
    const targetUrl = `http://127.0.0.1:${server.port}/`;
    const browser = new BrowserDriver({
      targetUrl,
      sessionId: "s-semantic-12345678",
      artifactsDir: join(root, "artifacts"),
      recording: "fast",
      onLog: () => {},
    });
    try {
      const initial = await browser.launch();
      const save = initial.elements.find((element) => element.label === "Save");
      expect(save?.role).toBe("button");
      const outcome = await browser.execute(
        "click",
        { ref: "e99", targetRole: "button", targetLabel: "Save" },
        1,
      );
      expect(outcome.ok).toBe(true);
      expect(outcome.snapshot?.text ?? "").toContain("Clicked by label");
    } finally {
      await browser.close();
      server.stop(true);
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);
});
