import {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { TargetError } from "./errors.ts";
import { assert, isRecord, type TargetManifest } from "./manifest.ts";
import { composeOverrideFile, instanceTelemetryDir, type TargetPaths } from "./state.ts";

export type TelemetryEvent = Record<string, unknown> & {
  readonly ts: number | string | null;
  readonly service: string;
  readonly kind: string;
};

export interface TelemetryFilter {
  readonly service: string | null;
  readonly kind: string | null;
  readonly sinceMs: number | null;
  readonly limit: number;
}

export interface TelemetryFileInfo {
  readonly file: string;
  readonly bytesRead: number;
  readonly events: number;
  readonly malformed: number;
  readonly truncated: boolean;
}

export interface TelemetryResult {
  readonly instance: string;
  readonly exists: boolean;
  readonly events: readonly TelemetryEvent[];
  readonly files: readonly TelemetryFileInfo[];
  readonly malformedLines: number;
  readonly truncated: boolean;
}

interface FileReadResult {
  readonly text: string;
  readonly bytesRead: number;
  readonly truncated: boolean;
}

const RUNTIME_EVENTS_FILE = "runtime.jsonl";
const MAX_TELEMETRY_READ_BYTES = 1_000_000;
const MAX_TELEMETRY_EVENTS = 5_000;
const MAX_EVENT_LINE_CHARS = 16_384;
const TELEMETRY_DIR_MODE = 0o777;

export function prepareTelemetryDir(paths: TargetPaths, name: string): string {
  const dir = instanceTelemetryDir(paths, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true, mode: TELEMETRY_DIR_MODE });
  chmodSync(dir, TELEMETRY_DIR_MODE);
  assert(existsSync(dir), "telemetry dir must exist after prepare");
  return dir;
}

export function appendRuntimeEvent(
  paths: TargetPaths,
  name: string,
  eventName: string,
  data: Record<string, unknown>,
): void {
  assert(eventName.length > 0 && eventName.length <= 120, "runtime event name must be bounded");
  const dir = instanceTelemetryDir(paths, name);
  mkdirSync(dir, { recursive: true, mode: TELEMETRY_DIR_MODE });
  const event = {
    ts: Date.now(),
    source: "replay",
    service: "runtime",
    kind: "lifecycle",
    name: eventName,
    data,
  };
  const line = JSON.stringify(event);
  assert(line.length > 0, "runtime event line must not be empty");
  if (line.length > MAX_EVENT_LINE_CHARS) {
    throw new TargetError(
      `runtime telemetry event ${eventName} exceeds ${MAX_EVENT_LINE_CHARS} chars`,
    );
  }
  writeFileSync(join(dir, RUNTIME_EVENTS_FILE), `${line}\n`, { flag: "a" });
}

export function writeComposeOverride(paths: TargetPaths, name: string, text: string): string {
  assert(text.length > 0, "compose override must not be empty");
  const file = composeOverrideFile(paths, name);
  mkdirSync(join(paths.overridesDir), { recursive: true });
  writeFileSync(file, text);
  assert(existsSync(file), "compose override must exist after write");
  return file;
}

export function parseSinceMs(value: string | null): number | null {
  if (value === null) {
    return null;
  }
  assert(value.length > 0, "since value must not be empty");
  if (/^\d+$/.test(value)) {
    const epoch = Number(value);
    if (Number.isSafeInteger(epoch)) {
      return epoch;
    }
  }
  const parsed = Date.parse(value);
  if (Number.isFinite(parsed)) {
    return parsed;
  }
  return null;
}

function readFileTail(file: string): FileReadResult | null {
  assert(file.length > 0, "telemetry file path must not be empty");
  if (!existsSync(file)) {
    return null;
  }
  const fd = openSync(file, "r");
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - MAX_TELEMETRY_READ_BYTES);
    const length = size - start;
    assert(length >= 0 && length <= MAX_TELEMETRY_READ_BYTES, "telemetry read must stay bounded");
    if (length === 0) {
      return { text: "", bytesRead: 0, truncated: false };
    }
    const buffer = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      const read = readSync(fd, buffer, offset, length - offset, start + offset);
      assert(read > 0, "telemetry read must make progress");
      offset += read;
    }
    let text = buffer.toString("utf8");
    const truncated = start > 0;
    if (truncated) {
      const newline = text.indexOf("\n");
      text = newline === -1 ? "" : text.slice(newline + 1);
    }
    return { text, bytesRead: length, truncated };
  } finally {
    closeSync(fd);
  }
}

function normalizeEvent(record: Record<string, unknown>): TelemetryEvent {
  assert(Object.keys(record).length > 0, "telemetry record must have keys");
  const rawTs = record["ts"];
  const ts = typeof rawTs === "number" || typeof rawTs === "string" ? rawTs : null;
  const service = typeof record["service"] === "string" ? record["service"] : "unknown";
  const kind = typeof record["kind"] === "string" ? record["kind"] : "event";
  return { ...record, ts, service, kind };
}

function eventTimestampMs(value: number | string | null): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function readTelemetryFile(
  file: string,
  label: string,
): { events: TelemetryEvent[]; info: TelemetryFileInfo } | null {
  assert(label.length > 0, "telemetry label must not be empty");
  const tail = readFileTail(file);
  if (tail === null) {
    return null;
  }
  const events: TelemetryEvent[] = [];
  let malformed = 0;
  for (const rawLine of tail.text.split("\n")) {
    const line = rawLine.trim();
    if (line.length === 0) {
      continue;
    }
    if (line.length > MAX_EVENT_LINE_CHARS) {
      malformed += 1;
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(line);
      if (!isRecord(parsed)) {
        malformed += 1;
        continue;
      }
      events.push(normalizeEvent(parsed));
    } catch {
      malformed += 1;
    }
  }
  assert(malformed <= events.length + malformed, "malformed count must be bounded");
  const info: TelemetryFileInfo = {
    file: label,
    bytesRead: tail.bytesRead,
    events: events.length,
    malformed,
    truncated: tail.truncated,
  };
  return { events, info };
}

function passesFilter(event: TelemetryEvent, filter: TelemetryFilter): boolean {
  assert(filter.limit > 0 && filter.limit <= MAX_TELEMETRY_EVENTS, "filter limit must be bounded");
  if (filter.service !== null && event.service !== filter.service) {
    return false;
  }
  if (filter.kind !== null && event.kind !== filter.kind) {
    return false;
  }
  if (filter.sinceMs !== null) {
    const tsMs = eventTimestampMs(event.ts);
    if (tsMs === null || tsMs < filter.sinceMs) {
      return false;
    }
  }
  return true;
}

export function readTelemetry(
  paths: TargetPaths,
  manifest: TargetManifest,
  name: string,
  filter: TelemetryFilter,
): TelemetryResult {
  assert(filter.limit > 0 && filter.limit <= MAX_TELEMETRY_EVENTS, "telemetry limit out of bounds");
  const dir = instanceTelemetryDir(paths, name);
  if (!existsSync(dir)) {
    return {
      instance: name,
      exists: false,
      events: [],
      files: [],
      malformedLines: 0,
      truncated: false,
    };
  }
  const obs = manifest.observability;
  const specs: Array<{ file: string; label: string }> = [
    { file: join(dir, RUNTIME_EVENTS_FILE), label: RUNTIME_EVENTS_FILE },
    { file: join(dir, obs.eventsFile), label: obs.eventsFile },
    { file: join(dir, obs.proxyAccessFile), label: obs.proxyAccessFile },
  ];
  const files: TelemetryFileInfo[] = [];
  const collected: TelemetryEvent[] = [];
  let malformedLines = 0;
  let fileTruncated = false;
  for (const spec of specs) {
    const parsed = readTelemetryFile(spec.file, spec.label);
    if (parsed === null) {
      continue;
    }
    files.push(parsed.info);
    malformedLines += parsed.info.malformed;
    fileTruncated = fileTruncated || parsed.info.truncated;
    for (const event of parsed.events) {
      if (passesFilter(event, filter)) {
        collected.push(event);
      }
    }
  }
  const indexed = collected.map((event, index) => ({
    event,
    index,
    ms: eventTimestampMs(event.ts) ?? 0,
  }));
  indexed.sort((left, right) => left.ms - right.ms || left.index - right.index);
  const trimmed = indexed.length > filter.limit;
  const chosen = (trimmed ? indexed.slice(indexed.length - filter.limit) : indexed).map(
    (item) => item.event,
  );
  assert(chosen.length <= filter.limit, "telemetry result must respect limit");
  return {
    instance: name,
    exists: true,
    events: chosen,
    files,
    malformedLines,
    truncated: trimmed || fileTruncated,
  };
}

