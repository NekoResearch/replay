import { describe, expect, test } from "bun:test";
import { isBrowserResourceLoadError } from "../src/server/browser.ts";

describe("browser detector classification", () => {
  test("excludes browser resource-load notices from application console errors", () => {
    expect(isBrowserResourceLoadError(
      "Failed to load resource: the server responded with a status of 422",
    )).toBe(true);
    expect(isBrowserResourceLoadError(
      "Failed to load resource: the server responded with a status of 401",
    )).toBe(true);
    expect(isBrowserResourceLoadError(
      "Failed to load resource: the server responded with a status of 500",
    )).toBe(true);
    expect(isBrowserResourceLoadError("Failed to load resource: net::ERR_FAILED")).toBe(true);
    expect(isBrowserResourceLoadError("TypeError: app is undefined")).toBe(false);
    expect(isBrowserResourceLoadError("Application console error")).toBe(false);
  });
});
