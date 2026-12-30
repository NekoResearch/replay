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

const ACTIVE_LEASES = new Map<string, string>();
const EXPLORER_ATTACHMENTS = new Map<string, Set<string>>();
const TARGET_KEY_PATTERN = /^[^\u0000]{1,700}$/;

function assertTargetKey(key: string): void {
  assert(TARGET_KEY_PATTERN.test(key), "target ownership key must be valid");
}

export function registerExplorerAttachment(targetKey: string, sessionId: string): void {
  assertTargetKey(targetKey);
  assert(sessionId.length > 0, "explorer attachment needs session id");
  if (ACTIVE_LEASES.has(targetKey)) {
    throw new TargetLeaseError("target has an active verification lease");
  }
  const set = EXPLORER_ATTACHMENTS.get(targetKey) ?? new Set<string>();
  assert(set.size < 64, "explorer attachment registry bounded");
  set.add(sessionId);
  EXPLORER_ATTACHMENTS.set(targetKey, set);
}

export function unregisterExplorerAttachment(targetKey: string, sessionId: string): void {
  assertTargetKey(targetKey);
  assert(sessionId.length > 0, "explorer detach needs session id");
  const set = EXPLORER_ATTACHMENTS.get(targetKey);
  if (set === undefined) return;
  set.delete(sessionId);
  if (set.size === 0) EXPLORER_ATTACHMENTS.delete(targetKey);
}

export function attachedExplorerCount(targetKey: string): number {
  assertTargetKey(targetKey);
  return EXPLORER_ATTACHMENTS.get(targetKey)?.size ?? 0;
}

export class SequentialVerificationTargetProvider implements VerificationTargetProvider {
  private readonly capabilitiesValue: VerificationTargetCapabilities;
  private readonly instance: string;
  private readonly releaseHook: () => Promise<void>;
  private readonly targetKey: string;

  constructor(
    manifest: TargetManifest,
    instance: string,
    releaseHook: () => Promise<void>,
    targetKey?: string,
  ) {
    assert(instance.length > 0, "lease provider needs instance");
    this.capabilitiesValue = verificationTargetCapabilities(manifest);
    this.instance = instance;
    this.releaseHook = releaseHook;
    this.targetKey = targetKey ?? `${manifest.id}:${instance}`;
    assertTargetKey(this.targetKey);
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
    if (ACTIVE_LEASES.has(this.targetKey)) {
      throw new TargetLeaseError("target already has an active verification lease");
    }
    if (attachedExplorerCount(this.targetKey) > 0 || options.explorerAttached) {
      throw new TargetLeaseError("target has an attached explorer; reset is forbidden");
    }
    const mode = assertTargetLeaseAllowed(this.capabilitiesValue, options.explorerAttached, false);
    const token = `${this.instance}:${Date.now()}`;
    ACTIVE_LEASES.set(this.targetKey, token);
    let released = false;
    return {
      mode,
      instance: this.instance,
      release: async () => {
        if (released) return;
        released = true;
        try {
          await this.releaseHook();
        } finally {
          if (ACTIVE_LEASES.get(this.targetKey) === token) {
            ACTIVE_LEASES.delete(this.targetKey);
          }
        }
        assert(!ACTIVE_LEASES.has(this.targetKey) || ACTIVE_LEASES.get(this.targetKey) !== token,
          "lease must stay released");
      },
    };
  }
}
