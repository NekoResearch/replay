import { describe, expect, test } from "bun:test";
import {
  OpenRequests,
  BACKGROUND_AFTER_MS,
  OPEN_REQUESTS_MAX,
  SCRIPT_WAIT_MS,
  STUCK_AFTER_MS,
} from "../src/server/browser-requests.ts";

function setup() {
  const clock = { nowMs: 1_000 };
  const open = new OpenRequests(() => clock.nowMs);
  const page = {};
  const request = (kind: "data" | "script") => {
    const key = {};
    open.add(key, kind, page, "http://a.test/code.js");
    return key;
  };
  return { clock, open, page, request };
}

describe("which open requests an action waits for", () => {
  test("a young request counts, whichever action started it", () => {
    const { clock, open, request } = setup();
    const save = request("data");
    clock.nowMs += 900;
    open.beginAction();
    clock.nowMs += 500;
    expect(open.quietForMs()).toBe(0);
    open.remove(save);
    clock.nowMs += 300;
    expect(open.quietForMs()).toBe(300);
  });

  test("an old request from an earlier action is background", () => {
    const { clock, open, request } = setup();
    request("data");
    clock.nowMs += BACKGROUND_AFTER_MS - 1;
    open.beginAction();
    expect(open.quietForMs()).toBe(0);
    clock.nowMs += 1;
    open.beginAction();
    clock.nowMs += 400;
    expect(open.quietForMs()).toBe(400);
  });

  test("a hanging script counts for a short time and is never reported", () => {
    const { clock, open, request } = setup();
    request("script");
    clock.nowMs += SCRIPT_WAIT_MS - 1;
    expect(open.quietForMs()).toBe(0);
    expect(open.takeUnfinished()).toEqual({ requests: 0, streams: 0 });
    clock.nowMs += 1;
    expect(open.quietForMs()).toBe(SCRIPT_WAIT_MS);
  });

  test("a shared worker's script is dropped by its URL, data of that URL is not", () => {
    const { open, request } = setup();
    request("script");
    request("data");
    open.removeScript("http://a.test/code.js");
    expect(open.size).toBe(1);
  });

  test("a request of a long action still counts, one from before it does not", () => {
    const { clock, open, request } = setup();
    request("data");
    clock.nowMs += 1;
    open.beginAction();
    clock.nowMs += BACKGROUND_AFTER_MS + 1;
    expect(open.takeUnfinished().requests).toBe(0);
    clock.nowMs += 1;
    open.beginAction();
    request("data");
    clock.nowMs += BACKGROUND_AFTER_MS + 1;
    expect(open.takeUnfinished().requests).toBe(1);
  });

  test("a request that only just started is not reported as hanging", () => {
    const { clock, open, request } = setup();
    request("data");
    clock.nowMs += STUCK_AFTER_MS - 1;
    expect(open.takeUnfinished().requests).toBe(0);
    clock.nowMs += 1;
    expect(open.takeUnfinished().requests).toBe(1);
  });

  test("a script is never a stream", () => {
    const { open, request } = setup();
    open.beginAction();
    open.becomeStream(request("script"));
    expect(open.takeUnfinished()).toEqual({ requests: 0, streams: 0 });
  });

  test("a hanging request is reported once", () => {
    const { clock, open, request } = setup();
    request("data");
    clock.nowMs += 5_000;
    expect(open.takeUnfinished()).toEqual({ requests: 1, streams: 0 });
    expect(open.takeUnfinished()).toEqual({ requests: 0, streams: 0 });
  });

  test("a stream opened inside a page is an answer, one from a page load is not", () => {
    const { clock, open, page, request } = setup();
    open.beginAction();
    const answer = request("data");
    open.becomeStream(answer);
    clock.nowMs += 5_000;
    expect(open.quietForMs()).toBe(0);
    expect(open.takeUnfinished()).toEqual({ requests: 0, streams: 1 });
    open.remove(answer);
    open.beginPageLoad();
    const live = {};
    open.add(live, "data", page, "http://a.test/live");
    open.beginAction();
    open.becomeStream(live);
    clock.nowMs += 400;
    expect(open.quietForMs()).toBe(400);
  });

  test("a closed page takes its requests with it, and the list stays bounded", () => {
    const { clock, open, page, request } = setup();
    for (let count = 0; count < OPEN_REQUESTS_MAX + 5; count += 1) request("data");
    expect(open.size).toBe(OPEN_REQUESTS_MAX);
    open.removePage(page);
    expect(open.size).toBe(0);
    clock.nowMs += 300;
    expect(open.quietForMs()).toBe(300);
  });
});
