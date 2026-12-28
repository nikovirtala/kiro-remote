/**
 * The emulator job of CI (.github/workflows/ci.yml) runs the packages named in its
 * `EMULATOR_PACKAGES`, and job `tests` skips every emulator suite. A package with an emulator
 * suite that is not in that list would therefore run its emulator suites in no job, without a
 * word. This test fails when the list and the packages with such suites differ, either way.
 *
 * A file asks for the emulator when it calls the one gate, `emulatorEnabled()`
 * (src/testing/suites.ts), or reads the switch `KIRO_REMOTE_EMULATOR_TEST` itself.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const me = fileURLToPath(import.meta.url);
const gate = fileURLToPath(new URL("../src/testing/suites.ts", import.meta.url));
const ASKS = new RegExp(["emulatorEnabled\\(", "KIRO_REMOTE_EMULATOR_TEST"].join("|"));

/** The packages in `EMULATOR_PACKAGES: a b c` of the workflow, each under @nikovirtala/kiro-remote-. */
function listed(): string[] {
  const workflow = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
  const line = workflow.match(/^\s*EMULATOR_PACKAGES:\s*(.+)$/m);
  if (!line?.[1]) {
    throw new Error("ci.yml has no EMULATOR_PACKAGES line");
  }
  return line[1]
    .replace(/^["']|["']$/g, "")
    .split(/\s+/)
    .filter((w) => w !== "")
    .map((w) => `@nikovirtala/kiro-remote-${w}`)
    .sort();
}

function* sources(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    if (
      name === "node_modules" ||
      name === "basic-host" ||
      name === "dist" ||
      name.startsWith(".")
    ) {
      continue;
    }
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      yield* sources(path);
    } else if (/\.(ts|mts|js|mjs)$/.test(name)) {
      yield path;
    }
  }
}

/** The workspace's packages, by name, with the files in them that ask for the emulator. */
function asking(): Map<string, string[]> {
  const dirs = [
    ...readdirSync(join(root, "packages")).map((d) => join(root, "packages", d)),
    join(root, "e2e"),
  ];
  const out = new Map<string, string[]>();
  for (const dir of dirs) {
    let name: string;
    try {
      name = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).name;
    } catch {
      continue;
    }
    const files = [...sources(dir)].filter(
      (f) => f !== me && f !== gate && ASKS.test(readFileSync(f, "utf8")),
    );
    if (files.length > 0) {
      out.set(
        name,
        files.map((f) => relative(root, f)),
      );
    }
  }
  return out;
}

describe("the packages that CI's emulator job runs", () => {
  it("are exactly the packages with a suite that asks for the emulator", () => {
    const found = asking();
    expect([...found.keys()].sort(), JSON.stringify(Object.fromEntries(found), null, 2)).toEqual(
      listed(),
    );
  });
});
