// What the kiro-cli version scripts share: what counts as a version, how two are compared, and how
// a value from outside is shown in a log. scripts/kiro-cli-latest.mjs and scripts/kiro-cli-pr.mjs
// import it. The file packages/bridge/kiro-cli.version is read only by scripts/kiro-cli-version.sh.

/**
 * Three plain numbers. No `v`, no pre-release, no build metadata, nothing around them, and no
 * leading zero (03.15.0 is not a version: semver forbids it, and Kiro does not publish one).
 */
export const VERSION = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;

export function isVersion(value) {
  return typeof value === "string" && VERSION.test(value);
}

/** The parts of a version as numbers (BigInt: a part may be longer than a double holds). */
function parts(version) {
  if (!isVersion(version)) throw new Error(`not a version: ${show(version)}`);
  return version.split(".").map((p) => BigInt(p));
}

/** -1, 0 or 1: 3.9.0 is less than 3.14.0, and 3.14.0 is less than 3.14.1. */
export function compare(a, b) {
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < 3; i++) {
    if (x[i] < y[i]) return -1;
    if (x[i] > y[i]) return 1;
  }
  return 0;
}

/** What moving from `from` to the newer `to` changes: `major`, `minor` or `patch`. */
export function kind(from, to) {
  const x = parts(from);
  const y = parts(to);
  if (y[0] !== x[0]) return "major";
  if (y[1] !== x[1]) return "minor";
  return "patch";
}

/**
 * A value read from outside, for a log or a message: printable ASCII only (no newline, so no line
 * of its own, and no escape sequence), at most 80 characters, in quotes.
 */
export function show(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  const printable = String(text).replace(/[^\x20-\x7e]/g, "?");
  return `"${printable.slice(0, 80)}${printable.length > 80 ? "..." : ""}"`;
}
