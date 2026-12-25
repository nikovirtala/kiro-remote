/** How much of a prompt the view shows of what a turn was asked (code points, not bytes). */
export const PROMPT_HEAD_CHARS = 200;

/**
 * The first `max` characters of `text`, counted in code points so a surrogate pair is never cut in
 * two, and without a replacement character that a byte-range read of UTF-8 can leave at its end.
 */
export function firstChars(text: string, max: number = PROMPT_HEAD_CHARS): string {
  const out: string[] = [];
  for (const ch of text) {
    if (out.length >= max) {
      break;
    }
    out.push(ch);
  }
  return out.join("");
}
