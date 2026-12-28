/**
 * The kiro-cli version of the bridge image is the one line of packages/bridge/kiro-cli.version.
 * These tests cover reading it (an empty, missing and malformed file), the leftovers that must not
 * win over it (the `-c kiroCliVersion` the pipeline passes from SSM, a KIRO_CLI_VERSION variable),
 * and what the real app does with them.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import {
  ignoredVersionNotice,
  KIRO_CLI_VERSION_FILE,
  KIRO_CLI_VERSION_PATH,
  parseKiroCliVersion,
  readKiroCliVersion,
} from "./kiro-cli-version.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const script = join(root, "scripts", "kiro-cli-version.sh");
const app = join(root, "packages", "cdk", "bin", "app.ts");

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "kiro-cli-version-"));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function fileWith(name: string, text: string): string {
  const file = join(dir, name);
  writeFileSync(file, text);
  return file;
}

/** What each contents should read as: the version, or undefined when it must be refused. */
const CONTENTS: Array<[label: string, text: string, version: string | undefined]> = [
  ["a version and a newline", "3.14.0\n", "3.14.0"],
  ["a version without a newline", "3.14.0", "3.14.0"],
  ["a version with spaces and CRLF around it", "  3.14.0 \r\n", "3.14.0"],
  ["a two-digit part", "10.20.30\n", "10.20.30"],
  ["nothing", "", undefined],
  ["only blank lines", "\n \n", undefined],
  ["a word", "latest\n", undefined],
  ["two parts", "3.14\n", undefined],
  ["a v prefix", "v3.14.0\n", undefined],
  ["a pre-release", "3.14.0-beta.1\n", undefined],
  ["a comment after the version", "3.14.0 # current\n", undefined],
  ["two lines", "3.14.0\n3.15.0\n", undefined],
  ["a comment line, then the version", "# kiro-cli\n3.14.0\n", undefined],
  ["a shell variable", "${KIRO_CLI_VERSION}\n", undefined],
];

describe("the version file", () => {
  test("holds one version, and is the file the app and the scripts read", () => {
    expect(KIRO_CLI_VERSION_PATH).toBe("packages/bridge/kiro-cli.version");
    expect(KIRO_CLI_VERSION_FILE).toBe(join(root, KIRO_CLI_VERSION_PATH));
    expect(readKiroCliVersion()).toMatch(/^\d+\.\d+\.\d+$/);
  });

  test("ends with a newline and holds nothing else, so a script can rewrite it with echo", () => {
    expect(readFileSync(KIRO_CLI_VERSION_FILE, "utf8")).toBe(`${readKiroCliVersion()}\n`);
  });
});

describe("reading the version", () => {
  test.each(CONTENTS)("%s", (label, text, version) => {
    const file = fileWith(`read-${label.replace(/\W+/g, "-")}`, text);
    if (version !== undefined) {
      expect(readKiroCliVersion(file)).toBe(version);
    } else {
      expect(() => readKiroCliVersion(file)).toThrow(/kiro-cli\.version/);
    }
  });

  test("an empty file fails with a message that says what to put in it", () => {
    expect(() => parseKiroCliVersion("\n")).toThrow(
      "packages/bridge/kiro-cli.version is empty: it must hold the kiro-cli version the bridge image is built from, one line like 3.14.0.",
    );
  });

  test("a malformed file fails with a message that shows what it holds", () => {
    expect(() => parseKiroCliVersion("latest\n")).toThrow(
      'packages/bridge/kiro-cli.version does not hold a kiro-cli version: "latest". It must be one line of three numbers, like 3.14.0.',
    );
  });

  test("a missing file fails with a message that names the file", () => {
    expect(() => readKiroCliVersion(join(dir, "no-such-file"))).toThrow(
      /packages\/bridge\/kiro-cli\.version cannot be read \(ENOENT\)/,
    );
  });
});

describe("scripts/kiro-cli-version.sh reads it the same way", () => {
  test.each(CONTENTS)("%s", (label, text, version) => {
    const file = fileWith(`script-${label.replace(/\W+/g, "-")}`, text);
    const r = spawnSync("bash", [script, file], { encoding: "utf8" });
    if (version !== undefined) {
      expect(r.status).toBe(0);
      expect(r.stdout).toBe(`${version}\n`);
    } else {
      expect(r.status).toBe(1);
      expect(r.stdout).toBe("");
      expect(r.stderr).toMatch(/^ERROR: .* (is empty|does not hold a kiro-cli version)/);
    }
  });

  test("a missing file fails", () => {
    const r = spawnSync("bash", [script, join(dir, "no-such-file")], { encoding: "utf8" });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/cannot be read/);
  });

  test("without an argument it prints the version of the repository's file", () => {
    const r = spawnSync("bash", [script], { encoding: "utf8" });
    expect(r.stdout).toBe(`${readKiroCliVersion()}\n`);
  });

  test("ignores a KIRO_CLI_VERSION in the environment", () => {
    const r = spawnSync("bash", [script], {
      encoding: "utf8",
      env: { ...process.env, KIRO_CLI_VERSION: "3.1.0" },
    });
    expect(r.stdout).toBe(`${readKiroCliVersion()}\n`);
  });
});

describe("leftover settings", () => {
  test("say nothing when none is set", () => {
    expect(ignoredVersionNotice("3.14.0", {})).toBeUndefined();
    expect(ignoredVersionNotice("3.14.0", { context: undefined, env: "" })).toBeUndefined();
    expect(ignoredVersionNotice("3.14.0", { context: "  " })).toBeUndefined();
  });

  test("name what is ignored and the version that is built", () => {
    expect(ignoredVersionNotice("3.14.0", { context: "3.1.0" })).toBe(
      "ignoring -c kiroCliVersion=3.1.0: the bridge image is built from kiro-cli 3.14.0, the version in packages/bridge/kiro-cli.version.",
    );
    expect(ignoredVersionNotice("3.14.0", { context: "3.1.0", env: "3.8.0" })).toContain(
      "-c kiroCliVersion=3.1.0 and KIRO_CLI_VERSION=3.8.0",
    );
  });
});

describe("the app", () => {
  const context = {
    publicBaseUrl: "https://kiro-remote.example.test",
    cognitoDomainPrefix: "kiro-remote-test",
    allowedRepos: "*/*",
  };

  /** Runs bin/app.ts as the CDK CLI does: the context in CDK_CONTEXT_JSON, the output in CDK_OUTDIR. */
  function synth(extraContext: Record<string, string>, env: Record<string, string>) {
    const out = mkdtempSync(join(dir, "out-"));
    const r = spawnSync(process.execPath, [app], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "",
        CDK_OUTDIR: out,
        CDK_CONTEXT_JSON: JSON.stringify({ ...context, ...extraContext }),
        ...env,
      },
    });
    // What `cdk deploy` hands to `docker build`: the build args of every bridge image asset.
    const assets = existsSync(join(out, "KiroRemoteStack.assets.json"))
      ? (JSON.parse(readFileSync(join(out, "KiroRemoteStack.assets.json"), "utf8")) as {
          dockerImages?: Record<string, { source: { dockerBuildArgs?: Record<string, string> } }>;
        })
      : {};
    const buildArgs = Object.values(assets.dockerImages ?? {}).map(
      (image) => image.source.dockerBuildArgs ?? {},
    );
    return { ...r, buildArgs };
  }

  test("builds the bridge image from the version of the file, with no setting at all", () => {
    const r = synth({}, {});
    expect(r.status).toBe(0);
    expect(r.buildArgs.length).toBeGreaterThan(0);
    for (const args of r.buildArgs) {
      expect(args).toEqual({ KIRO_CLI_VERSION: readKiroCliVersion() });
    }
    expect(r.stderr).not.toContain("ignoring");
  }, 60_000);

  test("is not moved by the -c kiroCliVersion the pipeline passes from SSM, nor by KIRO_CLI_VERSION", () => {
    const r = synth({ kiroCliVersion: "3.1.0" }, { KIRO_CLI_VERSION: "3.1.0" });
    expect(r.status).toBe(0);
    expect(r.buildArgs.length).toBeGreaterThan(0);
    for (const args of r.buildArgs) {
      expect(args).toEqual({ KIRO_CLI_VERSION: readKiroCliVersion() });
    }
    expect(r.stderr).toContain(
      `ignoring -c kiroCliVersion=3.1.0 and KIRO_CLI_VERSION=3.1.0: the bridge image is built from kiro-cli ${readKiroCliVersion()}`,
    );
  }, 60_000);

  test("is not moved by a malformed leftover either", () => {
    const r = synth({ kiroCliVersion: "latest" }, { KIRO_CLI_VERSION: "" });
    expect(r.status).toBe(0);
    expect(r.buildArgs.length).toBeGreaterThan(0);
    for (const args of r.buildArgs) {
      expect(args).toEqual({ KIRO_CLI_VERSION: readKiroCliVersion() });
    }
  }, 60_000);
});

describe("the app refuses to synthesize when the file does not hold a version", () => {
  const bad: Array<[string, () => string]> = [
    ["empty", () => parseKiroCliVersion("")],
    ["malformed", () => parseKiroCliVersion("3.14\n")],
    ["missing", () => readKiroCliVersion(join(tmpdir(), "no-such-kiro-cli.version"))],
  ];

  test.each(bad)("%s", async (_label, read) => {
    vi.resetModules();
    vi.doMock("../src/kiro-cli-version.ts", async (original) => ({
      ...(await original<typeof import("./kiro-cli-version.ts")>()),
      readKiroCliVersion: read,
    }));
    const saved = { json: process.env.CDK_CONTEXT_JSON, out: process.env.CDK_OUTDIR };
    process.env.CDK_CONTEXT_JSON = JSON.stringify({
      publicBaseUrl: "https://kiro-remote.example.test",
      cognitoDomainPrefix: "kiro-remote-test",
      allowedRepos: "*/*",
    });
    process.env.CDK_OUTDIR = mkdirSyncUnder(dir);
    try {
      await expect(import("../bin/app.ts")).rejects.toThrow(
        /packages\/bridge\/kiro-cli\.version (is empty|does not hold a kiro-cli version|cannot be read)/,
      );
    } finally {
      vi.doUnmock("../src/kiro-cli-version.ts");
      if (saved.json === undefined) delete process.env.CDK_CONTEXT_JSON;
      else process.env.CDK_CONTEXT_JSON = saved.json;
      if (saved.out === undefined) delete process.env.CDK_OUTDIR;
      else process.env.CDK_OUTDIR = saved.out;
    }
  });
});

function mkdirSyncUnder(parent: string): string {
  const d = join(parent, `out-${Math.random().toString(36).slice(2)}`);
  mkdirSync(d);
  return d;
}
