import { assert, type TargetManifest } from "../manifest.ts";
import type { TargetPaths } from "../state.ts";
import type { ShellBackend, ShellCapability } from "./contracts.ts";
import type { VerificationProfile } from "./profile.ts";
import { RemoteShellDriver } from "./remote-shell.ts";
import { TargetShellDriver } from "./shell-driver.ts";

export interface ShellTarget {
  readonly paths: TargetPaths;
  readonly manifest: TargetManifest;
  readonly instance: string;
  readonly profile: VerificationProfile | null;
  readonly artifactsDir: string;
  readonly backend: ShellBackend;
}

export function startShell(target: ShellTarget): ShellCapability {
  const { paths, manifest, instance, profile, artifactsDir, backend } = target;
  if (profile === null || !profile.shell.enabled) {
    throw new Error("shell is unavailable without an enabled verification profile");
  }
  assert(instance.length > 0, "shell needs a target instance");
  const endpoint = process.env["REPLAY_REMOTE_RUNNER_URL"] ?? "";
  if (backend === "remote-http" && endpoint.length === 0) {
    throw new Error("remote shell driver requires REPLAY_REMOTE_RUNNER_URL");
  }
  const driver = backend === "remote-http"
    ? new RemoteShellDriver({ profile, endpoint, artifactsDir })
    : new TargetShellDriver({ paths, manifest, instanceName: instance, profile, artifactsDir });
  driver.start();
  assert(driver.lifecycleState() === "active", "started shell driver must be active");
  return driver;
}
