import { assert, type TargetManifest } from "../manifest.ts";
import { readInstanceState, type TargetPaths } from "../state.ts";
import { downTarget, upTarget } from "../target.ts";
import { fetchHttpOracle } from "./http-oracle.ts";
import type { HttpOracleResponse } from "./oracle.ts";

export interface ModeProbe {
  fetchMode(mode: string, path: string): Promise<HttpOracleResponse | null>;
  close(): Promise<void>;
}

interface ProbeInstance {
  readonly name: string;
  readonly entryUrl: string | null;
}

const MODES_PROBED_MAX = 4;

function probeInstanceName(instance: string, mode: string, index: number): string {
  assert(instance.length > 0, "mode probe needs a base instance");
  assert(mode.length > 0, "mode probe needs a mode");
  const compactMode = mode.replace(/[^a-z0-9]/g, "").slice(0, 8);
  const compactInstance = instance.replace(/[^a-z0-9]/g, "").slice(-10);
  const name = `mp-${compactInstance}-${compactMode}-${index}`;
  assert(/^[a-z0-9][a-z0-9-]{0,31}$/.test(name), "probe instance name must be valid");
  return name;
}

export class TargetModeProbe implements ModeProbe {
  private readonly paths: TargetPaths;
  private readonly manifest: TargetManifest;
  private readonly instance: string;
  private readonly instances = new Map<string, ProbeInstance>();

  constructor(paths: TargetPaths, manifest: TargetManifest, instance: string) {
    assert(paths.root.length > 0, "mode probe needs a target root");
    assert(instance.length > 0, "mode probe needs an instance");
    this.paths = paths;
    this.manifest = manifest;
    this.instance = instance;
  }

  private async probeMode(mode: string): Promise<ProbeInstance | null> {
    const cached = this.instances.get(mode);
    if (cached !== undefined) {
      return cached;
    }
    if (this.instances.size >= MODES_PROBED_MAX) {
      return null;
    }
    const base = readInstanceState(this.paths, this.instance);
    if (base === null) {
      return null;
    }
    const name = probeInstanceName(this.instance, mode, this.instances.size + 1);
    try {
      const up = await upTarget(this.paths, this.manifest, {
        name,
        port: null,
        skipBuild: true,
        mode,
        rev: base.rev,
      });
      if (up.state.rev !== base.rev || up.state.targetMode !== mode) {
        await downTarget(this.paths, this.manifest, { name, all: false });
        return null;
      }
      const entry = { name: up.state.name, entryUrl: up.state.entryUrl };
      this.instances.set(mode, entry);
      return entry;
    } catch {
      return null;
    }
  }

  async fetchMode(mode: string, path: string): Promise<HttpOracleResponse | null> {
    assert(mode.length > 0, "mode probe requires a mode");
    assert(path.startsWith("/"), "mode probe requires an absolute path");
    const base = readInstanceState(this.paths, this.instance);
    if (base === null) {
      return null;
    }
    if (mode === base.targetMode) {
      return base.entryUrl === null ? null : fetchHttpOracle(base.entryUrl, path);
    }
    const entry = await this.probeMode(mode);
    if (entry === null || entry.entryUrl === null) {
      return null;
    }
    return fetchHttpOracle(entry.entryUrl, path);
  }

  async close(): Promise<void> {
    const entries = [...this.instances.values()];
    this.instances.clear();
    for (const entry of entries) {
      try {
        await downTarget(this.paths, this.manifest, { name: entry.name, all: false });
      } catch {
        continue;
      }
    }
  }
}
