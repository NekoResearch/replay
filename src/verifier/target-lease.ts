import { assert } from "../manifest.ts";
import type { TargetManifest } from "../manifest.ts";

export interface VerificationTargetCapabilities {
  readonly isolatedClone: boolean;
  readonly postExplorationReset: boolean;
  readonly reason: string;
}

export interface VerificationTargetLease {
  readonly mode: "isolated-clone" | "post-exploration-sequential";
  readonly instance: string;
  release(): Promise<void>;
}

export interface VerificationTargetProvider {
  capabilities(): VerificationTargetCapabilities;
  acquireLease(
    purpose: string,
    options: { readonly explorerAttached: boolean; readonly signal?: AbortSignal },
  ): Promise<VerificationTargetLease>;
}

export class TargetLeaseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TargetLeaseError";
  }
}

export function verificationTargetCapabilities(
  manifest: TargetManifest,
): VerificationTargetCapabilities {
  assert(manifest.version === 1 && manifest.id.length > 0, "lease capabilities need manifest");
  return {
    isolatedClone: false,
    postExplorationReset: true,
    reason: manifest.build.kind === "compose"
      ? "compose snapshot and clone are not supported; verify sequentially after exploration"
      : "container clone support is not advertised; verify sequentially after exploration",
  };
}

export function assertTargetLeaseAllowed(
  capabilities: VerificationTargetCapabilities,
  explorerAttached: boolean,
  requireIsolated: boolean,
): "isolated-clone" | "post-exploration-sequential" {
  assert(capabilities.reason.length > 0, "target lease capabilities need reason");
  if (requireIsolated) {
    if (!capabilities.isolatedClone) {
      throw new TargetLeaseError(
        `isolated verification clone unavailable: ${capabilities.reason}`,
      );
    }
    return "isolated-clone";
  }
  if (explorerAttached) {
    if (!capabilities.isolatedClone) {
      throw new TargetLeaseError(
        "verification cannot reset a target while an explorer is attached",
      );
    }
    return "isolated-clone";
  }
  if (!capabilities.postExplorationReset) {
    throw new TargetLeaseError("target does not support post-exploration reset");
  }
  return "post-exploration-sequential";
}

export class SequentialVerificationTargetProvider implements VerificationTargetProvider {
  private readonly capabilitiesValue: VerificationTargetCapabilities;
  private readonly instance: string;
  private readonly releaseHook: () => Promise<void>;
  private active = false;

  constructor(
    manifest: TargetManifest,
    instance: string,
    releaseHook: () => Promise<void>,
  ) {
    assert(instance.length > 0, "lease provider needs instance");
    this.capabilitiesValue = verificationTargetCapabilities(manifest);
    this.instance = instance;
    this.releaseHook = releaseHook;
  }

  capabilities(): VerificationTargetCapabilities {
    assert(this.capabilitiesValue.reason.length > 0, "lease provider capabilities valid");
    return this.capabilitiesValue;
  }

  async acquireLease(
    purpose: string,
    options: { readonly explorerAttached: boolean; readonly signal?: AbortSignal },
  ): Promise<VerificationTargetLease> {
    assert(purpose.length > 0, "lease purpose required");
    if (options.signal?.aborted === true) {
      throw new TargetLeaseError("target lease acquisition aborted");
    }
    if (this.active) {
      throw new TargetLeaseError("target already has an active verification lease");
    }
    const mode = assertTargetLeaseAllowed(this.capabilitiesValue, options.explorerAttached, false);
    this.active = true;
    let released = false;
    return {
      mode,
      instance: this.instance,
      release: async () => {
        if (released) return;
        released = true;
        this.active = false;
        await this.releaseHook();
        assert(this.active === false, "lease must stay released");
      },
    };
  }
}
