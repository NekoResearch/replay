import { assert } from "../manifest.ts";

interface RawNumbers {
  rawJSON(source: string): object;
  isRawJSON(value: unknown): boolean;
}

const HIDDEN = "***";
const RAW = JSON as JSON & RawNumbers;
const NAME = "(?:passw|passphrase|passcode|pwd|secret|token|jwt|api.?key|access.?key|" +
  "private.?key|session.?id|authorization|cookie|credential|card.?number|cvv|cvc|csrf|xsrf|" +
  "signature)";
const SECRET_NAME = new RegExp(NAME, "i");
const SECRET_WORD = /^(?:otp|pin|pass|auth|session|sid|refresh)$/i;
const LOOSE_NAME = /^(?:token|pass|auth|session|refresh|pin|signature|cookies?)$/i;
const COUNT_NAME = /tokens$/i;
const NAMED = /(?<![\w.$-])([\w.$-]{1,200})(\\?["'])?\s{0,5}([:=]|%3[ad])\s{0,5}/gi;
const QUOTED = /\\"[^"]*"?|"(?:[^"\\]|\\.)*"?|\\'[^']*'?|'(?:[^'\\]|\\.)*'?/y;
const NESTED = /[{[][\s\S]*/y;
const BARE = /[^\s"',;&<>(){}[\]]+/y;
const BARE_START = /[^\s"',;&<>(){}[\]]{6,200}/y;
const TAG = /<(?:input|meta)\b[^<>]{0,2000}/gi;
const TAG_NAME = /\b(?:name|id|type|property)\s{0,5}=\s{0,5}\\?["']?([\w.:[\]-]{1,200})/gi;
const TAG_VALUE = /\b((?:value|content)\s{0,5}=\s{0,5})(?:\\?"[^"]*"?|\\?'[^']*'?|[^\s"'<>]+)/gi;
const ELEMENT = /<([\w.:-]{1,80})(\s[^<>]{0,200})?>([^<]+)(?=<\/)/g;
const SECRET_PATH =
  /(\/(?:reset|verify|invite|confirm|activate|magic)[\w-]{0,30}\/)([\w.~-]{12,})/gi;
const RULES: readonly (readonly [RegExp, string])[] = [
  [new RegExp(`("[^"]{0,80}${NAME}[^"]{0,80}"\\s*:\\s*)[{[][\\s\\S]*$`, "gi"), `$1"${HIDDEN}"`],
  [new RegExp(`((?:^|[?&#])[^=&?#\\s]{0,80}${NAME}[^=&\\s]{0,80}=)[^&#\\s"'<>]*`, "gi"),
    `$1${HIDDEN}`],
  [new RegExp(`(name="[^"]{0,80}${NAME}[^"]{0,80}"[^\\r\\n]{0,200}\\r?\\n` +
    "(?:[^\\r\\n]{1,200}\\r?\\n)?\\r?\\n)[\\s\\S]*?(?=\\r?\\n--|$)", "gi"), `$1${HIDDEN}`],
  [/\b((?:set-)?cookie|authorization)\s{0,5}:\s{0,5}[^\r\n"]+/gi, `$1: ${HIDDEN}`],
  [/(:\/\/[^\s/:@"'?#]{0,200}:)[^\s/@"'?#]{1,500}(?=@)/g, `$1${HIDDEN}`],
  [/([?&]code=)[^&#\s"'<>]{16,}/gi, `$1${HIDDEN}`],
  [/\b(bearer|basic)\s{1,5}[\w.~+/=-]{8,}/gi, `$1 ${HIDDEN}`],
  [/\beyJ[\w-]{8,2000}\.[\w-]{8,}(?:\.[\w-]*)?/g, HIDDEN],
];

function isSecretName(name: string): boolean {
  assert(!SECRET_NAME.global && !SECRET_WORD.global, "a name test keeps no state");
  assert(!LOOSE_NAME.global && !COUNT_NAME.global, "a name test keeps no state");
  return SECRET_NAME.test(name) || SECRET_WORD.test(name.replace(/^(?:3f|2[36])/i, ""));
}

function secretValueEnd(text: string, from: number, name: string, isProse: boolean): number {
  assert(from >= 0 && from <= text.length, "a value starts inside its text");
  const endOf = (pattern: RegExp): number => {
    pattern.lastIndex = from;
    return pattern.test(text) ? pattern.lastIndex : from;
  };
  assert(QUOTED.sticky && NESTED.sticky && BARE.sticky, "a value is read where it starts");
  const end = Math.max(endOf(QUOTED), endOf(NESTED));
  if (end > from) return end;
  BARE_START.lastIndex = from;
  const start = BARE_START.exec(text)?.[0] ?? "";
  if (isProse && LOOSE_NAME.test(name) && !/\d/.test(start)) return from;
  const bare = endOf(BARE);
  const isCount = COUNT_NAME.test(name) && /^\d{1,12}$/.test(text.slice(from, bare));
  return isCount ? from : bare;
}

function hideNamed(text: string): string {
  const parts: string[] = [];
  let shownTo = 0;
  NAMED.lastIndex = 0;
  for (let found = NAMED.exec(text); found !== null; found = NAMED.exec(text)) {
    const [whole, name = "", quote, separator] = found;
    const from = found.index + whole.length;
    assert(from > shownTo || shownTo === 0, "a text is read forwards");
    if (!isSecretName(name)) continue;
    const end = secretValueEnd(text, from, name, separator === ":" && quote === undefined);
    if (end === from || text.slice(from, end) === HIDDEN) continue;
    const mark = /^\\?["']/.exec(text.slice(from, from + 2))?.[0] ??
      (quote === undefined ? "" : '"');
    parts.push(text.slice(shownTo, from), mark, HIDDEN, mark);
    shownTo = end;
    NAMED.lastIndex = end;
  }
  assert(shownTo <= text.length, "a text is read once");
  return parts.join("") + text.slice(shownTo);
}

function hideInMarkup(text: string): string {
  assert(TAG.global && ELEMENT.global, "every tag is read");
  const shown = text.replace(TAG, (tag) =>
    [...tag.matchAll(TAG_NAME)].some(([, name = ""]) => isSecretName(name))
      ? tag.replace(TAG_VALUE, `$1"${HIDDEN}"`) : tag);
  assert(text.length > 0 || shown.length === 0, "nothing is added to an empty text");
  return shown.replace(ELEMENT, (whole, name: string, rest: string | undefined) =>
    isSecretName(name) ? `<${name}${rest ?? ""}>${HIDDEN}` : whole);
}

function hideInText(text: string): string {
  const ruled = RULES.reduce((rest, [pattern, mask]) => rest.replace(pattern, mask), text);
  assert(RULES.every(([pattern]) => pattern.global), "every secret in a text is replaced");
  const shown = hideNamed(hideInMarkup(ruled)).replace(SECRET_PATH,
    (whole, path: string, value: string) => /\d/.test(value) ? `${path}${HIDDEN}` : whole);
  assert(text.length > 0 || shown.length === 0, "nothing is added to an empty text");
  return shown;
}

function hidePair(value: object): unknown {
  assert(value !== null, "a pair is an object");
  if (Array.isArray(value)) {
    const [name, held] = value;
    const isPair = value.length === 2 && typeof name === "string" && typeof held === "string";
    return isPair && isSecretName(name) ? [name, HIDDEN] : value;
  }
  const fields = value as Record<string, unknown>;
  const name = fields["name"] ?? fields["key"] ?? fields["field"] ?? fields["id"];
  assert(HIDDEN.length > 0, "a hidden value is still visible as hidden");
  if (typeof name !== "string" || !isSecretName(name) || !("value" in fields)) return value;
  return { ...fields, value: HIDDEN };
}

function hideInValue(key: string, value: unknown, context?: { source?: string }): unknown {
  assert(HIDDEN.length > 0, "a hidden value is still visible as hidden");
  if (value === null || typeof value === "boolean") return value;
  const isCount = typeof value === "number" && COUNT_NAME.test(key);
  if (isSecretName(key) && !isCount) return HIDDEN;
  assert(typeof value !== "undefined", "parsed JSON has no missing values");
  if (typeof value === "string") return hideInText(value);
  if (typeof value === "object") return RAW.isRawJSON(value) ? value : hidePair(value);
  const source = context?.source;
  return source === undefined || source === String(value) ? value : RAW.rawJSON(source);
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
