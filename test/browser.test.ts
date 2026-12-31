import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserSnapshot } from "../src/core/browser-snapshot.ts";
import { isLocalHost } from "../src/server/browser-egress.ts";
import { describeRef } from "../src/server/browser-elements.ts";
import { BrowserDriver, closeSharedBrowsers } from "../src/server/browser.ts";

const links = Array.from({ length: 120 }, (_, index) => `<a href="#${index}">L${index}</a>`);
const PAGES: Readonly<Record<string, string>> = {
  "/": `${links.join(" ")}
    <button onclick="out.textContent='late button'">Late</button>
    <div id="plain" style="cursor:pointer">Plain card</div>
    <select aria-label="Size"><option>Small</option><option>Large</option></select>
    <button ondblclick="out.textContent='double'">Twice</button>
    <button oncontextmenu="out.textContent='context';return false">Menu</button>
    <button onmouseenter="out.textContent='hovered'">Hover me</button>
    <button onclick="out.textContent=confirm('Delete it?')?'yes':'no'">Delete</button>
    <button onclick="out.textContent=String(prompt('Name?'))">Ask</button>
    <a href="/second" target="_blank">New tab</a>
    <input type="file" aria-label="Import" onchange="out.textContent=this.files[0].name">
    <iframe srcdoc="<button onclick='this.textContent=&quot;inner done&quot;'>Inner</button>">
    </iframe><p id="out"></p>
    <script>const out=document.getElementById("out");
    plain.addEventListener("click",()=>{out.textContent="plain clicked"});</script>`,
  "/second": "<h1>Second page</h1><a href=\"https://example.invalid/away\">Away</a>",
  "/twins": `<button onclick="out.textContent='first'">Edit</button>
    <button onclick="out.textContent='second'">Edit</button><p id="out"></p>`,
  "/errors": `<button onclick="fetch('/fail')">Fail</button>
    <button onclick="console.error('broken widget')">Log</button>
    <button onclick="setTimeout(()=>{throw new Error('boom')})">Throw</button>`,
  "/drag": `<div id="a" draggable="true" role="button" aria-label="Card">Card</div>
    <div role="region" aria-label="Done" style="height:80px;border:1px solid"
    ondragover="event.preventDefault()" ondrop="this.textContent='dropped'">Lane</div>`,
};

let root = "";
let server: ReturnType<typeof Bun.serve>;
let other: ReturnType<typeof Bun.serve>;
const otherRequests: string[] = [];

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "replay-browser-"));
  other = Bun.serve({
    port: 0,
    fetch: async (request) => {
      otherRequests.push(`${request.method} ${new URL(request.url).pathname}`);
      return new Response("<input name=user><input name=pass><button>Go</button>", {
        headers: { "content-type": "text/html" },
      });
    },
  });
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/leave") return Response.redirect(`http://localhost:${other.port}/login`);
      const body = PAGES[path];
      if (body === undefined) return new Response("nope", { status: 503 });
      return new Response(`<!doctype html><title>${path}</title><body>${body}</body>`, {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    },
  });
});

afterAll(async () => {
  await closeSharedBrowsers();
  await server.stop(true);
  await other.stop(true);
  rmSync(root, { recursive: true, force: true });
});

function refOf(snapshot: BrowserSnapshot | null, text: string): string {
  const line = snapshot?.tree.split("\n").find((item) => item.includes(text));
  const ref = /\[ref=(\w+)\]/.exec(line ?? "")?.[1];
  if (ref === undefined) throw new Error(`no ref for ${text}`);
  return ref;
}

async function withBrowser(
  path: string,
  body: (browser: BrowserDriver, first: BrowserSnapshot) => Promise<void>,
  extra: Partial<ConstructorParameters<typeof BrowserDriver>[0]> = {},
): Promise<void> {
  const browser = new BrowserDriver({
    targetUrl: `http://127.0.0.1:${server.port}${path}`,
    artifactsDir: mkdtempSync(join(root, "run-")),
    recording: "fast",
    ...extra,
  });
  try {
    await body(browser, await browser.launch());
  } finally {
    await browser.close();
  }
}

describe("page elements the old driver missed", () => {
  const cases = [
    ["a button after 120 links", "button \"Late\"", {}, "late button"],
    ["a plain div with a listener", "Plain card", {}, "plain clicked"],
    ["a double click", "button \"Twice\"", { count: 2 }, "double"],
    ["a right click", "button \"Menu\"", { button: "right" }, "context"],
    ["a button inside an iframe", "button \"Inner\"", {}, "inner done"],
  ] as const;
  for (const [name, text, args, expected] of cases) {
    test(name, () => withBrowser("/", async (browser, first) => {
      const outcome = await browser.execute("click", { ref: refOf(first, text), ...args }, 1);
      expect(outcome.error).toBeNull();
      expect(`${outcome.snapshot?.text}${outcome.snapshot?.tree}`).toContain(expected);
    }), 30_000);
  }

  test("hover, select and upload", () => withBrowser("/", async (browser, first) => {
    const hovered = await browser.execute("hover", { ref: refOf(first, "Hover me") }, 1);
    expect(hovered.snapshot?.text).toContain("hovered");
    const size = await browser.execute(
      "select", { ref: refOf(hovered.snapshot, "\"Size\""), value: "Large" }, 2,
    );
    expect(size.error).toBeNull();
    expect(size.snapshot?.tree).toContain("option \"Large\" [selected]");
    const uploaded = await browser.execute("upload", {
      ref: refOf(size.snapshot, "Import"), fileName: "people.csv", fileContent: "a,b\n1,2\n",
    }, 3);
    expect(uploaded.snapshot?.text).toContain("people.csv");
  }), 30_000);

  test("drag moves a card to a lane", () => withBrowser("/drag", async (browser, first) => {
    const outcome = await browser.execute(
      "drag", { ref: refOf(first, "Card"), toRef: refOf(first, "Done") }, 1,
    );
    expect(outcome.error).toBeNull();
    expect(outcome.snapshot?.text).toContain("dropped");
  }), 30_000);
});

describe("dialogs, tabs and navigation", () => {
  test("dialogs are accepted, reported and can be dismissed or answered", () =>
    withBrowser("/", async (browser, first) => {
      const yes = await browser.execute("click", { ref: refOf(first, "Delete") }, 1);
      expect(yes.snapshot?.text).toContain("yes");
      expect(yes.signals.join()).toContain("Delete it?");
      await browser.execute("dialog", { accept: false }, 2);
      const no = await browser.execute("click", { ref: refOf(yes.snapshot, "Delete") }, 3);
      expect(no.snapshot?.text).toContain("no");
      await browser.execute("dialog", { accept: true, text: "Ada" }, 4);
      const asked = await browser.execute("click", { ref: refOf(no.snapshot, "Ask") }, 5);
      expect(asked.snapshot?.text).toContain("Ada");
    }), 30_000);

  test("a new tab becomes current and off-target navigation is blocked", () =>
    withBrowser("/", async (browser, first) => {
      const opened = await browser.execute("click", { ref: refOf(first, "New tab") }, 1);
      expect(opened.snapshot?.text).toContain("Second page");
      const away = await browser.execute("click", { ref: refOf(opened.snapshot, "Away") }, 2);
      expect(away.signals.join()).toContain("left the target");
      const back = await browser.execute("tab", { index: 0 }, 3);
      expect(back.snapshot?.title).toBe("/");
      const escape = await browser.execute("navigate", { url: "https://example.invalid/" }, 4);
      expect(escape.ok).toBe(false);
      const history = await browser.execute("navigate", { url: "/second" }, 5);
      expect(history.snapshot?.title).toBe("/second");
      expect((await browser.execute("back", {}, 6)).snapshot?.title).toBe("/");
      expect((await browser.execute("forward", {}, 7)).snapshot?.title).toBe("/second");
    }), 30_000);
});

describe("egress", () => {
  test("a redirect off the target is undone and never receives credentials", () =>
    withBrowser("/twins", async (browser) => {
      const outcome = await browser.execute("navigate", { url: "/leave" }, 1);
      expect(outcome.signals.join()).toContain("redirect left the target");
      const after = await browser.execute("wait", { ms: 500 }, 2);
      expect(after.snapshot?.title).toBe("/twins");
      const login = await browser.login({
        path: "/leave", usernameSelector: "[name=user]", passwordSelector: "[name=pass]",
        submitSelector: "button", successPath: null,
      }, { username: "admin", password: "hunter2" });
      expect(login.ok).toBe(false);
      expect(login.error).not.toContain("hunter2");
      expect(otherRequests.every((request) => request === "GET /login")).toBe(true);
    }), 60_000);

  test("page scripts cannot reach other local services", () =>
    withBrowser("/twins", async (browser) => {
      const page = browser.page();
      const before = otherRequests.length;
      const result = await page.evaluate((url) =>
        fetch(url, { mode: "no-cors" }).then(() => "reached", () => "blocked"),
      `http://127.0.0.1:${other.port}/admin`);
      expect(result).toBe("blocked");
      expect(otherRequests.length).toBe(before);
    }), 30_000);

  test("private and local hosts are recognised", () => {
    const local = ["localhost", "app.localhost", "127.0.0.1", "[::1]", "10.1.2.3",
      "169.254.169.254", "192.168.1.1", "metadata.google.internal",
      "printer", "[::ffff:127.0.0.1]"];
    expect(local.filter((host) => !isLocalHost(host))).toEqual([]);
    expect(["example.com", "1.1.1.1", "fonts.gstatic.com"].filter(isLocalHost)).toEqual([]);
  });
});

describe("recorded steps", () => {
  test("replay by role, label and index in a new browser", async () => {
    let recorded: Record<string, unknown> = {};
    await withBrowser("/twins", async (browser, first) => {
      const lines = first.tree.split("\n").filter((line) => line.includes("\"Edit\""));
      const ref = /\[ref=(\w+)\]/.exec(lines[1] ?? "")?.[1] ?? "";
      const outcome = await browser.execute("click", { ref }, 1);
      expect(outcome.target).toEqual({ targetRole: "button", targetLabel: "Edit", targetIndex: 1 });
      recorded = { ...outcome.target };
    });
    await withBrowser("/twins", async (browser) => {
      const outcome = await browser.execute("click", recorded, 1);
      expect(outcome.snapshot?.text).toContain("second");
    }, { refMode: "position" });
  }, 30_000);

  test("authored positional refs still work", () =>
    withBrowser("/twins", async (browser) => {
      const outcome = await browser.execute("click", { ref: "e2" }, 1);
      expect(outcome.snapshot?.text).toContain("second");
    }, { refMode: "position" }), 30_000);

  test("describeRef reads a text-only element and rejects an unknown ref", () => {
    const tree = "- generic [ref=e1]:\n  - generic [ref=e2] [cursor=pointer]: Plain card";
    expect(describeRef(tree, "e2")).toEqual({
      targetRole: "generic", targetLabel: "Plain card", targetIndex: 0,
    });
    expect(describeRef(tree, "e9")).toBeNull();
  });
});

describe("signals and recording", () => {
  test("server errors, console errors and exceptions are reported", () =>
    withBrowser("/errors", async (browser, first) => {
      const failed = await browser.execute("click", { ref: refOf(first, "Fail") }, 1);
      expect(failed.signals.join()).toContain("HTTP 503");
      const logged = await browser.execute("click", { ref: refOf(failed.snapshot, "Log") }, 2);
      expect(logged.signals).toEqual(["console error: broken widget"]);
      const thrown = await browser.execute("click", { ref: refOf(logged.snapshot, "Throw") }, 3);
      expect(thrown.signals.join()).toContain("boom");
      expect(browser.detectors().httpErrors).toHaveLength(1);
      expect(browser.detectors().consoleErrors).toHaveLength(1);
      expect(browser.detectors().pageErrors).toHaveLength(1);
    }), 30_000);

  test("full recording saves a video, a trace and step screenshots", async () => {
    const artifactsDir = mkdtempSync(join(root, "full-"));
    const browser = new BrowserDriver({
      targetUrl: `http://127.0.0.1:${server.port}/twins`, artifactsDir, recording: "full",
    });
    await browser.launch();
    expect(await browser.close()).toEqual({ video: "video.webm", trace: "trace.zip" });
    expect(existsSync(join(artifactsDir, "steps/0000.jpg"))).toBe(true);
    expect(readFileSync(join(artifactsDir, "trace.zip")).byteLength).toBeGreaterThan(1_000);
  }, 30_000);

  test("abort closes the browser and later actions fail cleanly", async () => {
    const controller = new AbortController();
    const browser = new BrowserDriver({
      targetUrl: `http://127.0.0.1:${server.port}/twins`,
      artifactsDir: mkdtempSync(join(root, "abort-")),
      recording: "fast",
      signal: controller.signal,
    });
    await browser.launch();
    controller.abort();
    await browser.close();
    expect(browser.lifecycleState()).toBe("closed");
    await expect(browser.execute("snapshot", {}, 1)).rejects.toThrow();
  }, 30_000);
});
