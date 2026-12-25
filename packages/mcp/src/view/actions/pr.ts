/**
 * Pull request references, written here because the page imports nothing from the other
 * packages. The rule is the server's (`parsePrRef` and `prKeyOf` in
 * packages/core/src/github/pr-ref.ts), and the test file checks the two against each other.
 */

const OWNER = "[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})";
const REPO = "[A-Za-z0-9._-]{1,100}";
const SHORT_RE = new RegExp(`^(${OWNER})/(${REPO})#(\\d{1,9})$`);
const URL_RE = new RegExp(
  `^https://github\\.com/(${OWNER})/(${REPO})/pull/(\\d{1,9})(?:[/?#][^\\s]*)?$`,
);

export interface PrRef {
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
}

/** `owner/repo#n` or a github.com pull request address. Null when it is neither. */
export function parsePr(input: string): PrRef | null {
  const text = input.trim();
  const m = SHORT_RE.exec(text) ?? URL_RE.exec(text);
  if (!m) {
    return null;
  }
  const number = Number(m[3]);
  if (!Number.isSafeInteger(number) || number < 1) {
    return null;
  }
  return { owner: m[1] as string, repo: (m[2] as string).replace(/\.git$/, ""), number };
}

/** `owner/repo#n` in lower case: what two spellings of one pull request have in common. */
export function prKey(ref: PrRef): string {
  return `${ref.owner.toLowerCase()}/${ref.repo.toLowerCase()}#${ref.number}`;
}

/** `owner/repo#n` as typed, for the call. */
export function prShort(ref: PrRef): string {
  return `${ref.owner}/${ref.repo}#${ref.number}`;
}

/** The comparison key of whatever spelling a pull request has. Null when it is not one. */
export function prKeyOf(input: string): string | null {
  const ref = parsePr(input);
  return ref ? prKey(ref) : null;
}

/**
 * A reference that is safe to put in a note: the lower case `owner/repo#n` form and nothing
 * else. An address, a different case or anything with more in it is not one.
 */
export function safeRef(input: string | null | undefined): string | null {
  if (typeof input !== "string") {
    return null;
  }
  const m = SHORT_RE.exec(input);
  if (!m) {
    return null;
  }
  const ref = parsePr(input);
  return ref ? prKey(ref) : null;
}
