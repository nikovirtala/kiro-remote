/**
 * Comparing what a person typed with `asked`, which holds the first 200 characters of what a turn
 * was asked.
 *
 * The server cuts the text and the view does not see how: by 200 UTF-16 units (`slice(0, 200)`) or
 * by 200 code points. A cut by units can split a surrogate pair, and the half that is left is then
 * dropped, kept, or turned into U+FFFD on the way. Texts that are equal must not differ because
 * of that. So `asked` matches when it is any of the ways the typed text can have been cut. Nothing
 * longer than 200 characters is ever compared, and a short `asked` does not match a longer text
 * that merely starts the same.
 */

/** How many characters `asked` holds. */
export const ASKED_LENGTH = 200;

const REPLACEMENT = "\uFFFD";
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

/** The text with every lone surrogate turned into U+FFFD, as a well-formed encoder writes it. */
function wellFormed(text: string): string {
  return text.replace(LONE_SURROGATE, REPLACEMENT);
}

/** The first `ASKED_LENGTH` code points. */
function byCodePoints(text: string): string {
  let out = "";
  let count = 0;
  for (const ch of text) {
    if (count === ASKED_LENGTH) {
      break;
    }
    out += ch;
    count += 1;
  }
  return out;
}

/** Every text the server can have sent as `asked` for a prompt that was typed as `typed`. */
export function askedCandidates(typed: string): Set<string> {
  const out = new Set<string>();
  for (const text of new Set([typed, wellFormed(typed)])) {
    const units = text.slice(0, ASKED_LENGTH);
    out.add(units);
    out.add(byCodePoints(text));
    const last = units.charCodeAt(units.length - 1);
    // A cut by units through a pair leaves its high half at the end.
    if (units.length > 0 && isHighSurrogate(last)) {
      out.add(units.slice(0, -1));
      out.add(`${units.slice(0, -1)}${REPLACEMENT}`);
    }
  }
  return out;
}

/** Whether `asked` is what a turn that was asked `typed` shows. */
export function askedMatches(typed: string, asked: string): boolean {
  return askedCandidates(typed).has(asked);
}
