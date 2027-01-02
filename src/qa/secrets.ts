import { assert } from "../manifest.ts";
import type { Notebook } from "./notebook.ts";

const SECRETS_MAX = 1_000;
const SUBSTRING_CHARS_MIN = 4;
const UNCUT = /^[\w.-]+$/;
const COMMON_WORDS: ReadonlySet<string> = new Set([
  "admin", "demo", "guest", "login", "pass", "password", "root", "secret", "test", "user",
]);
const BEFORE = "(?<![\\p{L}\\p{N}])|(?<=%[0-9A-Fa-f]{2}|\\\\[bfnrt]|\\\\u[0-9A-Fa-f]{4})";
const STRUCTURAL_KEYS: ReadonlySet<string> = new Set([
  "job", "role", "id", "action", "state", "channel", "screenshot", "video", "trace",
  "timeline",
]);

function secretPattern(secret: string, whole: boolean): RegExp {
  assert(secret.length > 0, "a secret must not be empty");
  const wellFormed = Buffer.from(secret, "utf8").toString("utf8");
  const encoded = [
    encodeURIComponent(wellFormed), encodeURI(wellFormed),
    new URLSearchParams({ v: wellFormed }).toString().slice(2),
  ];
  const strict = encoded.map((form) => form.replace(/[!'()*]/g, (char) =>
    `%${char.charCodeAt(0).toString(16).toUpperCase()}`));
  const lower = [...encoded, ...strict].map((form) =>
    form.replace(/%[0-9A-F]{2}/g, (escape) => escape.toLowerCase()));
  const quoted = JSON.stringify(secret).slice(1, -1);
  const forms = [...new Set([secret, quoted, ...encoded, ...strict, ...lower])]
    .toSorted((left, right) => right.length - left.length)
    .map((form) => form.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  assert(forms.length <= 14, "a secret has a bounded number of forms");
  const body = `(?:${forms.join("|")})`;
  return whole
    ? new RegExp(`(?:${BEFORE})${body}(?![\\p{L}\\p{N}])`, "gu")
    : new RegExp(body, "g");
}

export class SecretMask {
  private readonly patterns = new Map<string, RegExp>();

  constructor(known: readonly string[] = []) {
    for (const secret of known) this.add(secret);
    assert(this.patterns.size <= SECRETS_MAX, "remembered secrets must stay bounded");
  }

  get values(): readonly string[] {
    return [...this.patterns.keys()];
  }

  add(secret: string): void {
    if (secret.trim().length === 0 || this.patterns.has(secret)) return;
    const oldest = this.patterns.keys().next().value;
    if (this.patterns.size >= SECRETS_MAX && oldest !== undefined) this.patterns.delete(oldest);
    const whole = secret.length < SUBSTRING_CHARS_MIN || COMMON_WORDS.has(secret.toLowerCase());
    this.patterns.set(secret, secretPattern(secret, whole));
    assert(this.patterns.size <= SECRETS_MAX, "remembered secrets must stay bounded");
  }

  hide(text: string, isCutOnly = false): string {
    assert(this.patterns.size <= SECRETS_MAX, "remembered secrets must stay bounded");
    assert(!UNCUT.global, "a secret test keeps no state");
    return [...this.patterns]
      .filter(([secret]) => !isCutOnly || !UNCUT.test(secret))
      .toSorted(([left], [right]) => right.length - left.length)
      .reduce((shown, [, pattern]) => shown.replace(pattern, "***"), text);
  }

  isIn(value: unknown): boolean {
    let found = false;
    const text = JSON.stringify(value, (_, part: unknown) => {
      if (typeof part === "string" && this.hide(part) !== part) found = true;
      return part;
    });
    assert(text === undefined || text.length > 0, "a checked value must serialize");
    return found;
  }

  hideEvent(data: Record<string, unknown>): Record<string, unknown> {
    if (this.patterns.size === 0) return data;
    const shown = JSON.parse(JSON.stringify(data), (key, value: unknown) =>
      typeof value === "string" && !STRUCTURAL_KEYS.has(key) ? this.hide(value) : value);
    assert(typeof shown === "object" && shown !== null, "a masked event stays an object");
    return shown as Record<string, unknown>;
  }

  hideNotebook(notebook: Notebook): Notebook {
    const hide = (text: string): string => this.hide(text);
    const charters = notebook.charters.map((charter) => ({
      ...charter, area: hide(charter.area), mission: hide(charter.mission),
      scenarios: charter.scenarios.map(hide), risks: charter.risks.map(hide),
      modifies: charter.modifies.map(hide), startPath: hide(charter.startPath),
      outcome: charter.outcome === null ? null : hide(charter.outcome),
    }));
    const suspicions = notebook.suspicions.map((item) => {
      const found = item.reproduction;
      return {
        ...item, title: hide(item.title), expected: hide(item.expected),
        actual: hide(item.actual), steps: item.steps.map(hide), startPath: hide(item.startPath),
        reproduction: found === null ? null : {
          ...found, reason: hide(found.reason), steps: found.steps.map(hide),
        },
      };
    });
    assert(charters.length === notebook.charters.length, "masking keeps every charter");
    assert(suspicions.length === notebook.suspicions.length, "masking keeps every suspicion");
    return {
      ...notebook, charters, suspicions,
      surfaces: notebook.surfaces === null ? null : hide(notebook.surfaces),
    };
  }
}
