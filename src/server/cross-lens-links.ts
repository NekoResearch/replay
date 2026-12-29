import { assert } from "../manifest.ts";
import {
  linkCrossLensFindings,
  type CrossLensFindingRecord,
  type CrossLensLink,
} from "../core/invariants/links.ts";
import type { SessionRecord } from "./types.ts";

const MAX_GROUP_SESSIONS = 100;
const MAX_FINDINGS_PER_SESSION = 64;

export function crossLensFindingRecords(
  sessions: readonly SessionRecord[],
  groupId: string,
): readonly CrossLensFindingRecord[] {
  assert(groupId.length > 0, "cross-lens grouping needs a group id");
  assert(sessions.length <= MAX_GROUP_SESSIONS, "cross-lens session list bounded");
  const records: CrossLensFindingRecord[] = [];
  for (const session of sessions) {
    if (session.groupId !== groupId) continue;
    if (session.arm !== "black-box" && session.arm !== "white-box") continue;
    assert(session.findings.length <= MAX_FINDINGS_PER_SESSION, "session findings bounded");
    for (let index = 0; index < session.findings.length; index += 1) {
      const finding = session.findings[index];
      if (finding === undefined) continue;
      records.push({
        sessionId: session.id,
        groupId,
        arm: session.arm,
        findingId: finding.id ?? `finding-${String(index + 1).padStart(2, "0")}`,
        title: finding.title,
        oracleSignature: finding.oracleSignature ?? null,
        invariantId: finding.invariantId ?? null,
      });
    }
  }
  assert(records.length <= MAX_GROUP_SESSIONS * MAX_FINDINGS_PER_SESSION, "records bounded");
  return records;
}

export function buildCrossLensLinks(
  sessions: readonly SessionRecord[],
  groupId: string,
): readonly CrossLensLink[] {
  const records = crossLensFindingRecords(sessions, groupId);
  const links = linkCrossLensFindings(records);
  assert(links.every((link) => link.groupId === groupId), "links must belong to group");
  return links;
}
