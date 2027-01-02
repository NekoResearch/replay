import { snapshotNodes, type BrowserSnapshot } from "../core/browser-snapshot.ts";
import { assert } from "../manifest.ts";

const QUOTE_WORDS_MIN = 3;
const QUOTE_CHARS_MAX = 200;
const SEGMENTER = new Intl.Segmenter(undefined, { granularity: "word" });

export function plainWords(text: string): string {
  const plain = ` ${text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;
  assert(plain.startsWith(" "), "plain words start at a word boundary");
  assert(plain.endsWith(" "), "plain words end at a word boundary");
  return plain;
}

export function pageWords(snapshot: BrowserSnapshot): string {
  assert(snapshot.url.length > 0, "a page that was seen has a URL");
  const labels = snapshotNodes(snapshot.tree).map((node) => node.label);
  const words = plainWords([snapshot.title, snapshot.text, ...labels].join("\n"));
  assert(words.length >= 1, "page words have a boundary");
  return words;
}

function wordsCount(text: string): number {
  assert(text.length <= QUOTE_CHARS_MAX, "a quote must stay bounded");
  const count = [...SEGMENTER.segment(text)].filter((part) => part.isWordLike === true).length;
  assert(count <= text.length, "a word has at least one character");
  return count;
}

export function quoteProblem(
  quote: string,
  seen: readonly string[],
  claim: string,
  typed: readonly string[],
): string | null {
  assert(seen.every((part) => part.length > 0), "remembered words have a boundary");
  assert(claim.length > 0, "a quote is weighed against a claim");
  const words = plainWords(quote);
  if (wordsCount(quote) < QUOTE_WORDS_MIN) {
    return `"${quote}" is too short to show intent: quote at least ${QUOTE_WORDS_MIN} words`;
  }
  const isSeen = seen.some((part) =>
    part.includes(words) || (!/\s/.test(quote) && part.includes(words.trim())));
  if (!isSeen) {
    return `"${quote}" is not in anything the application showed you: copy it exactly`;
  }
  if (typed.some((text) => plainWords(text).includes(words))) {
    return `"${quote}" is text that you typed, so it shows nothing about intent`;
  }
  return plainWords(claim).includes(words)
    ? `"${quote}" is already in the claim, so it shows nothing about intent` : null;
}
