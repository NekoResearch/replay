import { describe, expect, test } from "bun:test";
import { parseManifest } from "../src/manifest.ts";
import {
  SequentialVerificationTargetProvider,
  TargetLeaseError,
  assertTargetLeaseAllowed,
  verificationTargetCapabilities,
} from "../src/verifier/target-lease.ts";

function manifest(kind: "dockerfile" | "compose") {
  return parseManifest({
    version: 1,
    id: "lease-target",
    name: "Lease target",
    build: kind === "dockerfile"
      ? { kind, dockerfile: ".replay/target/Dockerfile", context: "." }
      : { kind, file: ".replay/target/compose.yaml" },
    entryPort: 8080,
  });
}

describe("verification target lease provider", () => {
  test("advertises sequential verification and forbids resetting an attached explorer", () => {
    const target = manifest("compose");
    const capabilities = verificationTargetCapabilities(target);
    expect(capabilities.isolatedClone).toBe(false);
    expect(capabilities.postExplorationReset).toBe(true);
    expect(() => assertTargetLeaseAllowed(capabilities, true, false)).toThrow(TargetLeaseError);
    expect(assertTargetLeaseAllowed(capabilities, false, false))
      .toBe("post-exploration-sequential");
    expect(() => assertTargetLeaseAllowed(capabilities, false, true)).toThrow(TargetLeaseError);
  });

  test("shared registry blocks a second concurrent lease for the same target", async () => {
    const target = manifest("compose");
    const firstProvider = new SequentialVerificationTargetProvider(
      target, "default", async () => undefined, "/tmp/root:default",
    );
    const secondProvider = new SequentialVerificationTargetProvider(
      target, "default", async () => undefined, "/tmp/root:default",
    );
    const lease = await firstProvider.acquireLease("first", { explorerAttached: false });
    await expect(secondProvider.acquireLease("second", { explorerAttached: false }))
      .rejects.toThrow(TargetLeaseError);
    await lease.release();
    const next = await secondProvider.acquireLease("next", { explorerAttached: false });
    await next.release();
  });

  test("leases sequentially and releases idempotently", async () => {
    let released = 0;
    const provider = new SequentialVerificationTargetProvider(
      manifest("dockerfile"),
      "verify-a",
      async () => {
        released += 1;
      },
    );
    const lease = await provider.acquireLease("candidate", { explorerAttached: false });
    expect(lease.mode).toBe("post-exploration-sequential");
    await expect(provider.acquireLease("second", { explorerAttached: false }))
      .rejects.toThrow(TargetLeaseError);
    await lease.release();
    await lease.release();
    expect(released).toBe(1);
    const next = await provider.acquireLease("next", { explorerAttached: false });
    await next.release();
  });
});
