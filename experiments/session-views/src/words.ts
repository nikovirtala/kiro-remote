/**
 * The marked words. Each way a piece of text can reach the model gets its own
 * word per run, so a word the model reports names the way it came in.
 */

/** The ways the server hands a word to the host, one word each per run. */
export const SERVER_WAYS = [
  "openStructured",
  "openText",
  "openMeta",
  "read",
  "readShared",
  "write",
] as const;
export type ServerWay = (typeof SERVER_WAYS)[number];

/** Every way, the note included. The view makes the note's word itself (see {@link makeWord}). */
export const WAYS = [...SERVER_WAYS, "note"] as const;
export type Way = (typeof WAYS)[number];

export type Words = Record<ServerWay, string>;

/** What each way means, for the report. */
export const WAY_LABELS: Record<Way, string> = {
  openStructured: "probe_open: structuredContent",
  openText: "probe_open: text content",
  openMeta: "probe_open: _meta",
  read: "probe_read result",
  readShared: "probe_read_shared result",
  write: "probe_write result",
  note: "ui/update-model-context note",
};

/** One word. It has no `g` flag, so `.test` keeps no state; add it to find every word in a text. */
export const WORD_PATTERN = /PROBE-[A-Z]{6}/;

/** A random integer in [0, max). */
export type RandomInt = (max: number) => number;

/** Unbiased, from the Web Crypto API that Node and every browser have. */
export const cryptoInt: RandomInt = (max) => {
  const limit = 256 - (256 % max);
  const byte = new Uint8Array(1);
  for (;;) {
    globalThis.crypto.getRandomValues(byte);
    const value = byte[0] ?? 0;
    if (value < limit) {
      return value % max;
    }
  }
};

const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

/** PROBE- and six capital letters. */
export function makeWord(random: RandomInt = cryptoInt): string {
  let word = "PROBE-";
  for (let i = 0; i < 6; i++) {
    word += LETTERS[random(LETTERS.length)];
  }
  return word;
}

/** One new word per server way, all different. */
export function makeWords(
  random: RandomInt = cryptoInt,
  taken: ReadonlySet<string> = new Set(),
): Words {
  const used = new Set(taken);
  const words = {} as Words;
  for (const way of SERVER_WAYS) {
    let word = makeWord(random);
    while (used.has(word)) {
      word = makeWord(random);
    }
    used.add(word);
    words[way] = word;
  }
  return words;
}
