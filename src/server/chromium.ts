import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { chromium } from "playwright-core";
import { assert } from "../manifest.ts";

const require = createRequire(import.meta.url);

function playwrightCoreVersion(): string {
  const raw: unknown = require("playwright-core/package.json");
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("playwright-core package metadata must be an object");
  }
  const version = (raw as Record<string, unknown>)["version"];
  if (typeof version !== "string" || version.length === 0) {
    throw new Error("playwright-core package metadata must include a version");
  }
  assert(version.length <= 64, "playwright-core version must stay bounded");
  return version;
}

const PLAYWRIGHT_CORE_VERSION = playwrightCoreVersion();

export const CHROMIUM_INSTALL_COMMAND =
  `bunx playwright-core@${PLAYWRIGHT_CORE_VERSION} install chromium`;

export interface ChromiumStatus {
  readonly installed: boolean;
  readonly executablePath: string;
  readonly version: string;
  readonly installCommand: string;
}

export function chromiumStatus(): ChromiumStatus {
  const executablePath = chromium.executablePath();
  assert(executablePath.length > 0, "chromium executable path must not be empty");
  const installed = existsSync(executablePath);
  assert(installed || executablePath.length > 0, "missing chromium must report its path");
  assert(PLAYWRIGHT_CORE_VERSION.length > 0, "playwright-core version must not be empty");
  return {
    installed,
    executablePath,
    version: PLAYWRIGHT_CORE_VERSION,
    installCommand: CHROMIUM_INSTALL_COMMAND,
  };
}

export function requireChromium(): ChromiumStatus {
  const status = chromiumStatus();
  if (!status.installed) {
    throw new Error(
      `Chromium is not installed at ${status.executablePath}. ` +
        `Run "${status.installCommand}" to install it.`,
    );
  }
  assert(status.installed, "requireChromium must return an installed status");
  assert(status.executablePath.length > 0, "installed chromium path must not be empty");
  return status;
}
