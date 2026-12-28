import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrowserDriver } from "../src/server/browser.ts";
import { chromiumStatus } from "../src/server/chromium.ts";

const chromiumAvailable = chromiumStatus().installed;

describe("semantic browser replay fallback", () => {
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
