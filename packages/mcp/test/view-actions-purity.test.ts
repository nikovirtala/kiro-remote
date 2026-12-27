/**
 * The rules run in the page, from one bundled file: they import nothing from other packages or
 * from Node, use no DOM, and take the clock, the ids and randomness as arguments.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const DIR = join(import.meta.dirname, "..", "src", "view", "actions");

function code(file: string): string {
  return readFileSync(join(DIR, file), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

const files = readdirSync(DIR).filter((f) => f.endsWith(".ts"));

describe("the rules of an action stand alone", () => {
  it("has the files that the page will bundle", () => {
    expect(files.sort()).toEqual([
      "delete-words.ts",
      "errors.ts",
      "index.ts",
      "pr-words.ts",
      "pr.ts",
      "rules.ts",
      "text.ts",
      "types.ts",
      "words.ts",
    ]);
  });

  it.each(files)("%s imports only its neighbours", (file) => {
    const specifiers = [...code(file).matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map(
      (m) => m[1] as string,
    );
    for (const s of specifiers) {
      expect(s, `${file} imports ${s}`).toMatch(/^\.\/[a-z-]+\.ts$/);
    }
  });

  it.each(files)("%s has no clock, random source, DOM or Node of its own", (file) => {
    const forbidden = [
      /\bDate\b/,
      /\bperformance\b/,
      /\bMath\.random\b/,
      /\bcrypto\b/,
      /\bsetTimeout\b|\bsetInterval\b|\bqueueMicrotask\b/,
      /\bdocument\b|\bwindow\b|\bnavigator\b|\blocalStorage\b|\bfetch\b/,
      /\bprocess\b|\bBuffer\b|\brequire\b|\bnode:/,
    ];
    const text = code(file);
    for (const re of forbidden) {
      expect(text, `${file} matches ${re}`).not.toMatch(re);
    }
  });
});
