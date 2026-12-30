import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import { defaultDataRoot, packageRoot } from "../layout.ts";
import { assert } from "../manifest.ts";
import type { SessionEvent, SessionRecord } from "./types.ts";

const SESSION_ID_PATTERN = /^s-[a-z0-9]{2,8}-[a-z0-9]{8,24}$/;
const MAX_EVENTS_PER_READ = 5_000;
const MAX_EVENT_LINE_CHARS = 512_000;
const MAX_EVENTS_READ_BYTES = 4_000_000;
const MAX_SESSIONS_LISTED = 100;
const EVENTS_FILE = "events.jsonl";
const META_FILE = "session.json";
const AGENT_STATE_FILE = "agent-state.json";
const MAX_AGENT_STATE_CHARS = 4_500_000;

export function repoRoot(): string {
  const root = packageRoot();
  assert(root.length > 0, "repo root must not be empty");
  return root;
}

export function newSessionId(): string {
  const random = randomBytes(6).toString("hex");
  const stamp = Date.now().toString(36).slice(-4).padStart(4, "0");
  return `s-${stamp}-${random}`;
}

export function defaultDataDir(): string {
  const configured = process.env["REPLAY_WEB_DATA_DIR"];
  if (configured !== undefined && configured.length > 0) {
    return resolve(configured);
  }
  return resolve(defaultDataRoot(), "web-sessions");
}

export class SessionStore {
  readonly root: string;

  constructor(root = defaultDataDir()) {
    assert(root.length > 0, "session store root must not be empty");
    this.root = resolve(root);
  }

  sessionDir(id: string): string {
    assert(SESSION_ID_PATTERN.test(id), "invalid session id");
    const dir = join(this.root, id);
    assert(dir.startsWith(this.root + sep), "session dir must stay inside store");
    return dir;
  }

  artifactsDir(id: string): string {
    return join(this.sessionDir(id), "artifacts");
  }

  stepsDir(id: string): string {
    return join(this.artifactsDir(id), "steps");
  }

  metaFile(id: string): string {
    return join(this.sessionDir(id), META_FILE);
  }

  eventsFile(id: string): string {
    return join(this.sessionDir(id), EVENTS_FILE);
  }

  agentStateFile(id: string): string {
    return join(this.sessionDir(id), AGENT_STATE_FILE);
  }

  writeAgentState(id: string, state: unknown): void {
    assert(SESSION_ID_PATTERN.test(id), "invalid session id for agent state");
    assert(state !== null && typeof state === "object", "agent state must be an object");
    const serialized = JSON.stringify(state);
    assert(serialized.length > 0, "agent state must serialize");
    if (serialized.length > MAX_AGENT_STATE_CHARS) {
      throw new Error(`agent state exceeds ${MAX_AGENT_STATE_CHARS} chars`);
    }
    const file = this.agentStateFile(id);
    const tmp = `${file}.tmp`;
    mkdirSync(this.sessionDir(id), { recursive: true });
    writeFileSync(tmp, `${serialized}\n`);
    renameSync(tmp, file);
    assert(existsSync(file), "agent state file must exist after write");
  }

  ledgerFile(id: string): string {
    return join(this.sessionDir(id), "ledger.jsonl");
  }

  writeLedger(id: string, events: readonly unknown[]): void {
    assert(SESSION_ID_PATTERN.test(id), "ledger write needs a valid session id");
    assert(Array.isArray(events), "ledger events must be an array");
    assert(events.length <= 4_000, "ledger event count must stay bounded");
    const lines = events.map((event) => JSON.stringify(event));
    for (const line of lines) {
      assert(line.length > 0 && line.length <= 512_000, "ledger line must stay bounded");
    }
    const file = this.ledgerFile(id);
    mkdirSync(this.sessionDir(id), { recursive: true });
    if (!existsSync(file)) {
      writeFileSync(file, lines.length === 0 ? "" : `${lines.join("\n")}\n`);
    } else {
      const existing = readFileSync(file, "utf8");
      assert(existing.length <= 8_000_000, "existing ledger jsonl must stay bounded");
      const existingCount = existing.split("\n").filter((line) => line.trim().length > 0).length;
      if (existingCount > lines.length) {
        const tmp = `${file}.tmp`;
        writeFileSync(tmp, lines.length === 0 ? "" : `${lines.join("\n")}\n`);
        renameSync(tmp, file);
      } else if (existingCount < lines.length) {
        appendFileSync(file, `${lines.slice(existingCount).join("\n")}\n`);
      }
    }
    assert(existsSync(file), "ledger jsonl must exist after write");
  }

  readAgentState(id: string): unknown {
    if (!SESSION_ID_PATTERN.test(id)) {
      return null;
    }
    const file = this.agentStateFile(id);
    if (!existsSync(file)) {
      return null;
    }
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
      assert(parsed !== null && typeof parsed === "object", "agent state must be an object");
      return parsed;
    } catch {
      return null;
    }
  }

  exists(id: string): boolean {
    return SESSION_ID_PATTERN.test(id) && existsSync(this.metaFile(id));
  }

  create(record: SessionRecord): void {
    assert(SESSION_ID_PATTERN.test(record.id), "invalid session id for create");
    assert(record.instruction.length > 0, "session needs an instruction");
    const dir = this.sessionDir(record.id);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(this.stepsDir(record.id), { recursive: true });
    this.writeMeta(record);
  }

  writeMeta(record: SessionRecord): void {
    assert(SESSION_ID_PATTERN.test(record.id), "invalid session id for meta");
    const dir = this.sessionDir(record.id);
    mkdirSync(dir, { recursive: true });
    const file = this.metaFile(record.id);
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`);
    renameSync(tmp, file);
  }

  read(id: string): SessionRecord | null {
    if (!SESSION_ID_PATTERN.test(id)) {
      return null;
    }
    const file = this.metaFile(id);
    if (!existsSync(file)) {
      return null;
    }
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (typeof parsed !== "object" || parsed === null) {
      return null;
    }
    const record = parsed as SessionRecord;
    return record.id === id ? record : null;
  }

  list(): SessionRecord[] {
    if (!existsSync(this.root)) {
      return [];
    }
    const records: SessionRecord[] = [];
    for (const entry of readdirSync(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !SESSION_ID_PATTERN.test(entry.name)) {
        continue;
      }
      try {
        const record = this.read(entry.name);
        if (record !== null) {
          records.push(record);
        }
      } catch {
        continue;
      }
    }
    records.sort((left, right) => right.startedAt - left.startedAt);
    return records.slice(0, MAX_SESSIONS_LISTED);
  }

  appendEvent(id: string, event: SessionEvent): void {
    assert(SESSION_ID_PATTERN.test(id), "invalid session id for event");
    assert(event.seq >= 0, "event seq must be non-negative");
    const line = JSON.stringify(event);
    if (line.length > MAX_EVENT_LINE_CHARS) {
      throw new Error(`session event exceeds ${MAX_EVENT_LINE_CHARS} chars`);
    }
    appendFileSync(this.eventsFile(id), `${line}\n`);
  }

  readEvents(id: string, sinceSeq = 0, limit = MAX_EVENTS_PER_READ): SessionEvent[] {
    assert(SESSION_ID_PATTERN.test(id), "invalid session id for events");
    assert(sinceSeq >= 0 && limit >= 1 && limit <= MAX_EVENTS_PER_READ, "event read bounds");
    const file = this.eventsFile(id);
    if (!existsSync(file)) {
      return [];
    }
    const text = readTailText(file, MAX_EVENTS_READ_BYTES);
    const events: SessionEvent[] = [];
    for (const raw of text.split("\n")) {
      const line = raw.trim();
      if (line.length === 0) {
        continue;
      }
      try {
        const parsed = JSON.parse(line) as SessionEvent;
        if (typeof parsed.seq === "number" && parsed.seq > sinceSeq) {
          events.push(parsed);
        }
      } catch {
        continue;
      }
    }
    events.sort((left, right) => left.seq - right.seq);
    return events.slice(-limit);
  }

  artifactPath(id: string, relative: string): string {
    assert(SESSION_ID_PATTERN.test(id), "invalid session id for artifact");
    assert(relative.length > 0 && !relative.startsWith("/"), "artifact path must be relative");
    assert(!relative.split("/").includes(".."), "artifact path must not escape");
    const base = this.artifactsDir(id);
    const target = resolve(base, relative);
    assert(target === base || target.startsWith(base + sep), "artifact must stay in artifacts");
    return target;
  }
}

function readTailText(file: string, maxBytes: number): string {
  const size = statSync(file).size;
  const start = Math.max(0, size - maxBytes);
  const length = size - start;
  assert(length >= 0 && length <= maxBytes, "tail read must stay bounded");
  if (length === 0) {
    return "";
  }
  const buffer = Buffer.allocUnsafe(length);
  const fd = openSync(file, "r");
  try {
    let offset = 0;
    while (offset < length) {
      const read = readSync(fd, buffer, offset, length - offset, start + offset);
      assert(read > 0, "tail read must progress");
      offset += read;
    }
  } finally {
    closeSync(fd);
  }
  const text = buffer.toString("utf8");
  if (start === 0) {
    return text;
  }
  const newline = text.indexOf("\n");
  return newline === -1 ? "" : text.slice(newline + 1);
}
