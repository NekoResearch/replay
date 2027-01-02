import { assert } from "../manifest.ts";

const HIDDEN = "***";
const NAME = "(?:passw|passphrase|passcode|pwd|secret|token|jwt|api.?key|private.?key|" +
  "session.?id|authorization|cookie|credential|card.?number|cvv|cvc)";
const SECRET_NAME = new RegExp(NAME, "i");
const RULES: readonly (readonly [RegExp, string])[] = [
  [new RegExp(`("[^"]{0,80}${NAME}[^"]{0,80}"\\s*:\\s*)[{[][\\s\\S]*$`, "gi"), `$1"${HIDDEN}"`],
  [new RegExp(`("[^"]{0,80}${NAME}[^"]{0,80}"\\s*:\\s*)(?:"(?:[^"\\\\]|\\\\.)*"?|[^\\s,}\\]]+)`,
    "gi"), `$1"${HIDDEN}"`],
  [new RegExp(`((?:^|[?&#])[^=&?#\\s]{0,80}${NAME}[^=&\\s]{0,80}=)[^&#\\s]*`, "gi"), `$1${HIDDEN}`],
  [new RegExp(`(name="[^"]{0,80}${NAME}[^"]{0,80}"[^\\r\\n]{0,200}\\r?\\n` +
    "(?:[^\\r\\n]{1,200}\\r?\\n)?\\r?\\n)[\\s\\S]*?(?=\\r?\\n--|$)", "gi"), `$1${HIDDEN}`],
  [/\b((?:set-)?cookie|authorization)\s*:\s*[^\r\n"]+/gi, `$1: ${HIDDEN}`],
  [new RegExp(`\\b([\\w-]{0,80}${NAME}[\\w-]{0,80}\\s*[:=]\\s*)(?=[^\\s"',;&]*\\d)[^\\s"',;&]{6,}`,
    "gi"), `$1${HIDDEN}`],
  [/\b(bearer|basic)\s+[\w.~+/=-]{8,}/gi, `$1 ${HIDDEN}`],
  [/\beyJ[\w-]{8,}\.[\w-]{8,}(?:\.[\w-]*)?/g, HIDDEN],
];

function hideInText(text: string): string {
  const shown = RULES.reduce((rest, [pattern, mask]) => rest.replace(pattern, mask), text);
  assert(RULES.every(([pattern]) => pattern.global), "every secret in a text is replaced");
  assert(text.length > 0 || shown.length === 0, "nothing is added to an empty text");
  return shown;
}

function hideInValue(key: string, value: unknown): unknown {
  assert(HIDDEN.length > 0, "a hidden value is still visible as hidden");
  if (value === null || typeof value === "boolean") return value;
  if (SECRET_NAME.test(key)) return HIDDEN;
  assert(typeof value !== "undefined", "parsed JSON has no missing values");
  return typeof value === "string" ? hideInText(value) : value;
}

export function withoutSecretFields(text: string): string {
  assert(!SECRET_NAME.global, "a name test keeps no state");
  if (!/^\s*[{[]/.test(text)) return hideInText(text);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text, hideInValue);
  } catch {
    return hideInText(text);
  }
  assert(typeof parsed === "object", "an object or a list stays one");
  return JSON.stringify(parsed);
}
