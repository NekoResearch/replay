import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser } from "playwright-core";
import type { BrowserSnapshot } from "../src/core/browser-snapshot.ts";
import { EgressProxy, isLocalHost } from "../src/server/browser-egress.ts";
import { BrowserSignals } from "../src/server/browser-signals.ts";
import { describeRef } from "../src/server/browser-elements.ts";
import { acquireBrowser } from "../src/server/browser-pool.ts";
import { watchSharedWorkers } from "../src/server/browser-workers.ts";
import { BrowserDriver, closeSharedBrowsers } from "../src/server/browser.ts";
import { BrowserLostError } from "../src/verifier/contracts.ts";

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
  "/slow-tab": "<a href=/slow target=_blank>Report</a>",
  "/download-tab": "<a href=/export.csv target=_blank>Export</a>",
  "/flash-tab": `<button onclick="for (let n = 0; n < 8; n += 1) window.open('/twins').close()">
    Flash</button>`,
  "/slow": "<h1>Slow page</h1><a href=https://example.invalid/ target=_blank>Outside</a>",
  "/live": `<button onclick="fetch('/reply').then(()=>{out.textContent='saved'})">Save</button>
    <button onclick="fetch('/hang')">Stall</button><p id="out"></p>
    <script>const out=document.getElementById("out");
    fetch(location.search.slice(1)).catch(()=>undefined)</script>`,
  "/autosave": `<input aria-label=Name oninput="setTimeout(()=>fetch('/save')
    .then(()=>{out.textContent='autosaved'}),200)"><button>Other</button><p id="out"></p>
    <script>const out=document.getElementById("out")</script>`,
  "/loading": `<button>Other</button><p id="out">loading</p><script>fetch('/wait7')
    .then(()=>{document.getElementById("out").textContent='loaded'})</script>`,
  "/chat": `<button onclick="ask('/answer')">Ask</button>
    <button onclick="ask('/stream')">Endless</button><p id="out"></p>
    <script>const out=document.getElementById("out");
    async function ask(path){out.textContent='thinking ';const reply=await fetch(path);
    const reader=reply.body.getReader();for(;;){const part=await reader.read();
    if(part.done)break;out.append(new TextDecoder().decode(part.value))}}</script>`,
  "/stream-script": `<h1>Ready</h1><script src="/stream"></script>`,
  "/frames": `<button onclick="const inner=document.createElement('iframe');
    inner.src='/second';inner.onload=()=>fetch('/stream');
    document.body.append(inner)">Embed</button>`,
  "/popup": `<button onclick="window.tab=window.open('/live?/hang')">Open</button>
    <button onclick="window.tab.close()">Nothing</button>`,
  "/polls": `<h1>Polls</h1><script>const poll=()=>fetch('/quick').then(()=>setTimeout(poll,50));
    poll()</script>`,
  "/bad-host": `<h1>Ready</h1><button onclick="location='http://xn--a/p'">Leave</button>
    <script>fetch("http://xn--a/p").catch(()=>0)</script>`,
  "/hung-script": `<h1>Ready</h1><script async src="/hang"></script>`,
  "/patched": `<h1>Patched</h1><script>window.setTimeout=()=>0;performance.now=()=>1;
    Object.defineProperty(globalThis,Symbol.for("replay.unchangedForMs"),{value:1});</script>`,
  "/natives": `<p id="out"></p><script>out.textContent=[
    SharedWorker.prototype.constructor===SharedWorker,
    Object.getOwnPropertyNames(globalThis).some((name)=>/replay/i.test(name))].join()</script>`,
  "/shared": `<h1>Shared</h1><script>new SharedWorker("/worker.js#main")</script>`,
  "/draws": `<button onclick="draw(0)">Draw</button>
    <button onclick="const code=document.createElement('script');code.src='/late.js';
    document.head.append(code)">Load</button>
    <button onclick="import('/late.js')">Import</button>
    <button onclick="setTimeout(()=>{const end=performance.now()+900;
    while(performance.now()<end);
    setTimeout(()=>{out.textContent='computed'},150)},100)">Busy</button>
    <button onclick="setInterval(()=>{out.textContent=String(performance.now())},40)">Tick</button>
    <p id="out"></p><script>const out=document.getElementById("out");
    function draw(row){out.append("row"+row+" ");if(row<5)setTimeout(draw,200,row+1)}</script>`,
  "/pin": "<input type=password aria-label=Pin><input aria-label=Name>",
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
    websocket: { message: () => undefined },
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
    websocket: { message: (socket, message) => void socket.send(message) },
    fetch: async (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/slow") await Bun.sleep(900);
      if (path === "/reply") return Bun.sleep(700).then(() => new Response("ok"));
      if (path === "/worker.js") {
        return new Response("1", { headers: { "content-type": "text/javascript" } });
      }
      if (path === "/late.js") {
        await Bun.sleep(700);
        return new Response("document.getElementById(\"out\").textContent='code ran'", {
          headers: { "content-type": "text/javascript" },
        });
      }
      if (path === "/hang") return Bun.sleep(9_000).then(() => new Response("late"));
      if (path === "/quick") return Bun.sleep(150).then(() => new Response("ok"));
      if (path === "/save") return Bun.sleep(1_500).then(() => new Response("ok"));
      if (path === "/wait7") return Bun.sleep(7_000).then(() => new Response("ok"));
      if (path === "/answer") {
        return new Response(new ReadableStream({
          start: async (stream) => {
            for (const word of ["one ", "two ", "three"]) {
              await Bun.sleep(900);
              stream.enqueue(new TextEncoder().encode(word));
            }
            stream.close();
          },
        }), { headers: { "content-type": "text/event-stream" } });
      }
      if (path === "/stream") {
        return new Response(new ReadableStream({
          start: (stream) => stream.enqueue(new TextEncoder().encode(": open\n\n")),
        }), { headers: { "content-type": "text/event-stream" } });
      }
      if (path === "/echo" && server.upgrade(request, { data: undefined })) return undefined;
      if (path === "/export.csv") {
        return new Response("a,b", {
          headers: { "content-disposition": "attachment; filename=export.csv" },
        });
      }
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

test("a new tab that loads slowly still becomes current", () =>
  withBrowser("/slow-tab", async (browser, first) => {
    const opened = await browser.execute("click", { ref: refOf(first, "Report") }, 1);
    expect(opened.snapshot?.text).toContain("Slow page");
    const away = await browser.execute("click", { ref: refOf(opened.snapshot, "Outside") }, 2);
    expect(away.signals.join()).toContain("left the target");
    expect(away.durationMs).toBeLessThan(4_000);
  }), 30_000);

test("tabs that close at once leave the first page current", () =>
  withBrowser("/flash-tab", async (browser, first) => {
    const flashed = await browser.execute("click", { ref: refOf(first, "Flash") }, 1);
    expect(flashed.snapshot?.title).toBe("/flash-tab");
    const after = await browser.execute("navigate", { url: "/twins" }, 2);
    expect(after.snapshot?.title).toBe("/twins");
  }), 30_000);

test("a download that opens in a new tab is reported and the browser stays usable", () =>
  withBrowser("/download-tab", async (browser, first) => {
    const clicked = await browser.execute("click", { ref: refOf(first, "Export") }, 1);
    expect(clicked.signals.join()).toContain("download started: export.csv");
    expect(clicked.snapshot?.title).toBe("/download-tab");
    const after = await browser.execute("navigate", { url: "/twins" }, 2);
    expect(after.snapshot?.title).toBe("/twins");
  }), 30_000);

describe("egress", () => {
  test("a redirect off the target is undone and never receives credentials", () =>
    withBrowser("/twins", async (browser) => {
      const outcome = await browser.execute("navigate", { url: "/leave" }, 1);
      expect(outcome.signals.join()).toContain("went to a private or unknown host");
      const after = await browser.execute("navigate", { url: "/twins" }, 2);
      expect(after.snapshot?.title).toBe("/twins");
      const login = await browser.login({
        path: "/leave", usernameSelector: "[name=user]", passwordSelector: "[name=pass]",
        submitSelector: "button", successPath: null,
      }, { username: "admin", password: "hunter2" });
      expect(login.ok).toBe(false);
      expect(login.error).not.toContain("hunter2");
      expect(otherRequests).toEqual([]);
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

  test("redirected requests and sockets cannot reach other local services", () =>
    withBrowser("/twins", async (browser) => {
      const results = await browser.page().evaluate(async (host) => Promise.all([
        fetch("/leave", { mode: "no-cors" }).then(() => "reached", () => "blocked"),
        new Promise<string>((done) => {
          const socket = new WebSocket(`ws://${host}/socket`);
          socket.onopen = () => done("reached");
          socket.onerror = () => done("blocked");
        }),
      ]), `127.0.0.1:${other.port}`);
      expect(results).toEqual(["blocked", "blocked"]);
      expect(otherRequests).toEqual([]);
    }), 30_000);

  test("the page keeps its own sockets", () => withBrowser("/twins", async (browser) => {
    const reply = await browser.page().evaluate(() => new Promise<string>((done) => {
      const socket = new WebSocket(`ws://${location.host}/echo`);
      socket.onopen = () => socket.send("hello");
      socket.onmessage = (message) => done(String(message.data));
      socket.onerror = () => done("failed");
    }));
    expect(reply).toBe("hello");
  }), 30_000);

  test("refused connections are released", async () => {
    const blocked: string[] = [];
    const proxy = new EgressProxy("http://127.0.0.1:1", (address) => blocked.push(address));
    const port = Number(new URL(await proxy.start()).port);
    const refuse = () => new Promise<void>((done) => {
      const socket = connect({ host: "127.0.0.1", port });
      socket.on("connect", () => socket.write(
        Buffer.from([5, 1, 0, 5, 1, 0, 1, 127, 0, 0, 1, 0, 9]),
      ));
      socket.on("data", (bytes) => { if (bytes.length > 2 || bytes[0] !== 5) done(); });
      setTimeout(done, 400);
    });
    await Promise.all(Array.from({ length: 60 }, refuse));
    await Bun.sleep(1_000);
    expect(blocked.length).toBe(60);
    expect(proxy.openSockets).toBe(0);
    proxy.close();
  }, 10_000);

  test("blocked requests leave room for real errors and are cut after masking", () => {
    const logs: unknown[] = [];
    const signals = new BrowserSignals("http://app", (entry) => logs.push(entry),
      (text) => text.replaceAll("correct-horse", "***"));
    for (let index = 0; index < 3_000; index += 1) {
      signals.note(`blocked ${index}`);
      signals.log("blocked", { index });
    }
    signals.record("http5xx", `${"x".repeat(392)}correct-horse`);
    const fresh = signals.takeFresh();
    expect(fresh.length).toBe(5);
    expect(fresh.at(-1)).toEndWith("x***");
    expect(logs.length).toBe(2_000);
  });

  test("private and local hosts are recognised", () => {
    const local = ["localhost", "app.localhost", "127.0.0.1", "[::1]", "10.1.2.3",
      "169.254.169.254", "192.168.1.1", "metadata.google.internal",
      "printer", "[::ffff:127.0.0.1]", "172.31.0.1", "100.64.0.1", "0.0.0.0", "240.0.0.1", "[::]",
      "[fe80::1]", "[fd00::1]", "[ff02::1]", "[2002:7f00:1::]", "[2001::1]", "[64:ff9b::7f00:1]"];
    expect(local.filter((host) => !isLocalHost(host))).toEqual([]);
    const open = ["example.com", "1.1.1.1", "172.32.0.1", "[2606:4700::1111]", "[2001:4860::8]"];
    expect(open.filter(isLocalHost)).toEqual([]);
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

describe("waiting for a page to settle", () => {
  test("an action waits for its own request, not for the live stream of the page", () =>
    withBrowser("/live?/stream", async (browser, first) => {
      const saved = await browser.execute("click", { ref: refOf(first, "Save") }, 1);
      expect(saved.snapshot?.text).toContain("saved");
      expect(saved.durationMs).toBeGreaterThanOrEqual(700);
      expect(saved.durationMs).toBeLessThan(4_000);
      expect(saved.signals).toEqual([]);
    }), 20_000);

  test("opening a page with a live stream does not wait for the stream", () =>
    withBrowser("/draws", async (browser) => {
      const opened = await browser.execute("navigate", { url: "/live?/stream" }, 1);
      expect(opened.durationMs).toBeLessThan(4_000);
      expect(opened.signals).toEqual([]);
    }), 20_000);

  test("an action waits for a save that the action before it caused", () =>
    withBrowser("/autosave", async (browser, first) => {
      const typed = await browser.execute("type", { ref: refOf(first, "Name"), text: "a" }, 1);
      await Bun.sleep(300);
      const next = await browser.execute("click", { ref: refOf(typed.snapshot, "Other") }, 2);
      expect(next.snapshot?.text).toContain("autosaved");
    }), 20_000);

  test("an action waits for page data that is still loading, and hears of it once", () =>
    withBrowser("/loading", async (browser, first) => {
      expect(first.text).toContain("loading");
      const next = await browser.execute("click", { ref: refOf(first, "Other") }, 1);
      expect(next.snapshot?.text).toContain("loaded");
      expect(next.signals).toHaveLength(1);
    }), 20_000);

  test("an answer that streams in is read to its end", () =>
    withBrowser("/chat", async (browser, first) => {
      const asked = await browser.execute("click", { ref: refOf(first, "Ask") }, 1);
      expect(asked.snapshot?.text).toContain("thinking one two three");
      expect(asked.signals).toEqual([]);
    }), 20_000);

  test("an answer that is still streaming is announced, not called stuck", () =>
    withBrowser("/chat", async (browser, first) => {
      const asked = await browser.execute("click", { ref: refOf(first, "Endless") }, 1);
      expect(asked.signals.join()).toContain("still streaming");
      expect(browser.detectors().stuckLoading).toEqual([]);
    }), 20_000);

  test("a script that never loads holds a page briefly and is not called stuck", () =>
    withBrowser("/draws", async (browser) => {
      const opened = await browser.execute("navigate", { url: "/hung-script" }, 1);
      expect(opened.snapshot?.text).toContain("Ready");
      expect(opened.durationMs).toBeLessThan(4_000);
      expect(browser.detectors().stuckLoading).toEqual([]);
    }), 20_000);

  test("a script that answers as an event stream does not break the driver", () =>
    withBrowser("/draws", async (browser) => {
      const opened = await browser.execute("navigate", { url: "/stream-script" }, 1);
      expect(opened.snapshot?.text).toContain("Ready");
      expect(browser.detectors().stuckLoading).toEqual([]);
    }), 30_000);

  test("a request to an address that cannot be parsed does not break the driver", () =>
    withBrowser("/draws", async (browser) => {
      const opened = await browser.execute("navigate", { url: "/bad-host" }, 1);
      expect(opened.snapshot?.text).toContain("Ready");
      expect(opened.signals.join()).toContain("request failed: GET http://xn--a/p");
      expect(browser.detectors().requestFailures).toEqual([]);
      const left = await browser.execute("click", { ref: refOf(opened.snapshot, "Leave") }, 2);
      expect(left.durationMs).toBeLessThan(4_000);
      expect(left.signals.join()).toContain("was blocked: xn--a");
      const back = await browser.execute("back", {}, 3);
      expect(back.snapshot?.text).toContain("Ready");
    }), 20_000);

  test("a frame that loads does not turn an answer into a live stream", () =>
    withBrowser("/frames", async (browser, first) => {
      const embedded = await browser.execute("click", { ref: refOf(first, "Embed") }, 1);
      expect(embedded.signals.join()).toContain("still streaming");
    }), 20_000);

  test("a page that polls is not called stuck, and is announced once", () =>
    withBrowser("/draws", async (browser) => {
      const opened = await browser.execute("navigate", { url: "/polls" }, 1);
      const next = await browser.execute("snapshot", {}, 2);
      expect(opened.signals.join()).toContain("still loading data");
      expect(next.signals).toEqual([]);
      expect(browser.detectors().stuckLoading).toEqual([]);
    }), 30_000);

  test("a closed tab takes its requests with it", () =>
    withBrowser("/popup", async (browser, first) => {
      await browser.execute("click", { ref: refOf(first, "Open") }, 1);
      expect(browser.signals.requests.size).toBeGreaterThan(0);
      await browser.page().close();
      expect(browser.signals.requests.size).toBe(0);
    }), 20_000);

  test("a page that replaces its clock and timers cannot slow an action down", () =>
    withBrowser("/draws", async (browser) => {
      const opened = await browser.execute("navigate", { url: "/patched" }, 1);
      expect(opened.durationMs).toBeLessThan(4_000);
      expect(browser.detectors().stuckLoading).toEqual([]);
    }), 20_000);

  test("a page sees its own unmodified globals", () =>
    withBrowser("/natives", async (_, first) => expect(first.text).toBe("true,false")), 20_000);

  for (const [button, text] of [
    ["Draw", "row5"], ["Load", "code ran"], ["Import", "code ran"], ["Busy", "computed"],
  ] as const) {
    test(`an action waits until the page has finished: ${button}`, () =>
      withBrowser("/draws", async (browser, first) => {
        const done = await browser.execute("click", { ref: refOf(first, button) }, 1);
        expect(done.snapshot?.text).toContain(text);
        expect(done.signals).toEqual([]);
      }), 20_000);
  }

  test("a shared worker does not hold up a page", () =>
    withBrowser("/draws", async (browser) => {
      const opened = await browser.execute("navigate", { url: "/shared" }, 1);
      expect(opened.snapshot?.text).toContain("Shared");
      expect(opened.durationMs).toBeLessThan(1_900);
      expect(opened.signals).toEqual([]);
    }), 20_000);

  test("a page that never stops changing does not hold an action for long", () =>
    withBrowser("/draws", async (browser, first) => {
      const ticking = await browser.execute("click", { ref: refOf(first, "Tick") }, 1);
      expect(ticking.durationMs).toBeLessThan(4_000);
      expect(ticking.signals.join()).toContain("still changing");
      const next = await browser.execute("snapshot", {}, 2);
      expect(next.signals).toEqual([]);
    }), 20_000);

  test("a request the action left hanging is still reported", () =>
    withBrowser("/live?/stream", async (browser, first) => {
      const stalled = await browser.execute("click", { ref: refOf(first, "Stall") }, 1);
      expect(stalled.signals.join()).toContain("requests were still running");
      const next = await browser.execute("snapshot", {}, 2);
      expect(next.signals).toEqual([]);
    }), 20_000);
});

describe("watching shared workers", () => {
  const watched = (failing: string | null) => {
    const calls: string[] = [];
    const step = async (name: string) => {
      calls.push(name);
      if (name === failing) throw new Error(`${name} failed`);
    };
    const session = { on: () => undefined, send: () => step("send"), detach: () => step("detach") };
    const browser = {
      isConnected: () => true, browserType: () => ({ name: () => "chromium" }),
      newBrowserCDPSession: async () => { await step("open"); return session; },
    } as unknown as Browser;
    return { calls, browser };
  };

  for (const [failing, expected] of [
    [null, ["open", "send", "detach"]], ["open", ["open"]], ["send", ["open", "send", "detach"]],
  ] as const) {
    test(`a watch always ends cleanly, failing at ${failing}`, async () => {
      const { calls, browser } = watched(failing);
      const stop = await watchSharedWorkers(browser, () => undefined);
      await stop();
      expect(calls).toEqual([...expected]);
    });
  }

  for (const when of ["during the launch", "after the launch"]) {
    test(`the browser session is closed by a driver stopped ${when}`, async () => {
      const shared = await acquireBrowser("chromium");
      const open = shared.newBrowserCDPSession.bind(shared);
      const controller = new AbortController();
      let detached = 0;
      shared.newBrowserCDPSession = async () => {
        const session = await open();
        const detach = session.detach.bind(session);
        session.detach = async () => { detached += 1; await detach(); };
        if (when === "during the launch") {
          controller.abort();
          await Bun.sleep(200);
        }
        return session;
      };
      try {
        const browser = new BrowserDriver({
          targetUrl: `http://127.0.0.1:${server.port}/twins`, recording: "fast",
          artifactsDir: mkdtempSync(join(root, "watch-")), signal: controller.signal,
        });
        await browser.launch().catch(() => undefined);
        await browser.close();
        await Bun.sleep(300);
        expect(detached).toBe(1);
      } finally {
        shared.newBrowserCDPSession = open;
      }
    }, 20_000);
  }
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
    expect(await browser.close()).toEqual({
      video: "video.webm", trace: "trace.zip", timeline: "timeline.json",
    });
    expect(existsSync(join(artifactsDir, "steps/0000.jpg"))).toBe(true);
    expect(readFileSync(join(artifactsDir, "trace.zip")).byteLength).toBeGreaterThan(1_000);
  }, 30_000);

  test("a crashed page or a closed browser is reported as lost", async () => {
    await withBrowser("/twins", async (browser) => {
      await browser.page().context().close();
      await expect(browser.execute("snapshot", {}, 1)).rejects.toThrow(BrowserLostError);
    });
    await withBrowser("/twins", async (browser) => {
      await browser.page().goto("chrome://crash").catch(() => undefined);
      await expect(browser.execute("snapshot", {}, 1)).rejects.toThrow(BrowserLostError);
    });
  }, 60_000);

  test("two callers closing together both receive the recording", () =>
    withBrowser("/twins", async (browser) => {
      const [first, second] = await Promise.all([browser.close(), browser.close()]);
      expect(first.video).not.toBeNull();
      expect(second).toEqual(first);
    }, { recording: "full" }), 60_000);

  test("a page that keeps leaving the target ends the job", () =>
    withBrowser("/twins", async (browser) => {
      const page = browser.page();
      await page.route("http://example.invalid/**", (route) =>
        route.fulfill({ contentType: "text/html", body: "<title>outside</title>" }));
      let left = 0;
      page.on("framenavigated", (frame) => { if (frame.url().includes("invalid")) left += 1; });
      for (let leave = 0; leave < 200 && left <= 51; leave += 1) {
        await page.goto("http://example.invalid/", { timeout: 2_000 }).catch(() => undefined);
      }
      expect(left).toBeGreaterThan(50);
      await expect(browser.execute("snapshot", {}, 99)).rejects.toThrow("kept leaving");
    }), 60_000);

  test("a password field is reported whatever its label says", () =>
  {
    const secrets: string[] = [];
    return withBrowser("/pin", async (browser, first) => {
      const pin = await browser.execute("type", { ref: refOf(first, "Pin"), text: "2468" }, 1);
      const name = await browser.execute("type", { ref: refOf(first, "Name"), text: "Ada" }, 2);
      expect([pin.secret, name.secret]).toEqual([true, false]);
      expect(secrets).toEqual(["2468"]);
    }, { onSecret: (secret) => void secrets.push(secret) });
  }, 30_000);

  test("text typed at a field that is gone is hidden without naming it a secret", () => {
    const secrets: string[] = [];
    return withBrowser("/pin", async (browser) => {
      const gone = await browser.execute("type", { ref: "e999", text: "2468" }, 1);
      expect([gone.ok, gone.secret]).toEqual([false, true]);
      expect(secrets).toEqual([]);
    }, { onSecret: (secret) => void secrets.push(secret) });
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
