import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { assert } from "./manifest.ts";

export function packageRoot(): string {
  const root = resolve(import.meta.dir, "..");
  assert(root.length > 0, "package root must not be empty");
  return root;
}

export function isSourceCheckout(): boolean {
  const source = existsSync(join(packageRoot(), ".git"));
  assert(typeof source === "boolean", "source checkout check must be boolean");
  return source;
}

export function defaultDataRoot(): string {
  const root = isSourceCheckout()
    ? join(packageRoot(), "data")
    : join(homedir(), ".replay", "data");
  const resolved = resolve(root);
  assert(resolved.length > 0, "data root must not be empty");
  return resolved;
}
