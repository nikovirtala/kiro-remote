import assert from "node:assert/strict";
import { test } from "node:test";
import { RunStore } from "../src/runs.ts";
import { makeWord, makeWords, SERVER_WAYS, WORD_PATTERN } from "../src/words.ts";

test("a word is PROBE- and six capital letters", () => {
  for (let i = 0; i < 50; i++) {
    assert.match(makeWord(), /^PROBE-[A-Z]{6}$/);
  }
  assert.equal(WORD_PATTERN.flags, "");
});

test("each way has its own word", () => {
  const words = makeWords();
  assert.deepEqual(Object.keys(words), [...SERVER_WAYS]);
  assert.equal(new Set(Object.values(words)).size, SERVER_WAYS.length);
});

test("a repeated draw is thrown away, so words never collide", () => {
  let n = 0;
  // The first two ways would get the same word if repeats were kept.
  const random = (max: number) => (n++ < 12 ? 1 : n % max);
  const words = makeWords(random);
  assert.equal(new Set(Object.values(words)).size, SERVER_WAYS.length);
});

test("each run gets new words", () => {
  const runs = new RunStore();
  const a = runs.open();
  const b = runs.open();
  assert.notEqual(a.id, b.id);
  const all = [...Object.values(a.words), ...Object.values(b.words)];
  assert.equal(new Set(all).size, all.length);
});

test("the note's word is the view's: the server keeps it when the view records it", () => {
  const runs = new RunStore();
  const run = runs.open();
  assert.equal(run.noteWord, undefined);
  runs.record(run.id, "note", "s9", { word: "PROBE-ABCDEF" });
  assert.equal(runs.get(run.id)?.noteWord, "PROBE-ABCDEF");
});
