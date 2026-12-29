/**
 * The daily move of the kiro-cli version (.github/workflows/kiro-cli-version.yml): the real scripts,
 * run against a local bare git repository as `origin`, a fake `gh` on PATH that records its calls,
 * and a local server as Kiro's download host. Nothing here reaches GitHub or Kiro.
 *
 *   scripts/kiro-cli-latest.mjs       is there a newer, served version?
 *   scripts/kiro-cli-pr.mjs           opens, moves or leaves alone the pull request
 *   scripts/kiro-cli-token-check.mjs  does the token still work?
 *
 * The rules of the workflow files are in the last describe block.
 */

import { execFile, execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const LATEST = join(root, "scripts/kiro-cli-latest.mjs");
const PR = join(root, "scripts/kiro-cli-pr.mjs");
const TOKEN = join(root, "scripts/kiro-cli-token-check.mjs");
const FILE = "packages/bridge/kiro-cli.version";
const REPO = "nikovirtala/kiro-remote";
const BRANCH = "kiro-cli/version";
const BOT = "41898282+github-actions[bot]@users.noreply.github.com";
const PACKAGE = "kirocli-aarch64-linux-musl.zip";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function tmp(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `kiro-cli-version-${label}-`));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

function node(script: string, env: Record<string, string>, cwd = root): Promise<Run> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [script],
      { cwd, env: { PATH: process.env.PATH ?? "", HOME: tmpdir(), ...env }, timeout: 60_000 },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
        resolve({ code, stdout, stderr });
      },
    );
  });
}

// ---------------------------------------------------------------------------------------------
// Kiro's download host: the manifest, the index the install script reads, and the package.
// ---------------------------------------------------------------------------------------------

interface Host {
  /** What the manifest says is the latest version (any value, to try bad ones). */
  version?: unknown;
  /** The manifest's body as it is, instead of one made from `version`. */
  manifestBody?: string;
  manifestStatus?: number;
  /** Does the manifest list the aarch64 musl package, and does index.json list it. */
  listed?: boolean;
  indexed?: boolean;
  /** The status of a request for the package itself. */
  packageStatus?: number;
}

const SHA = "a".repeat(64);

async function host(options: Host): Promise<{ base: string; requests: string[] }> {
  const requests: string[] = [];
  const version = options.version;
  const download = `${String(version)}/${PACKAGE}`;
  const server: Server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    const send = (status: number, body = "") => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(body);
    };
    if (req.url === "/stable/latest/manifest.json") {
      if (options.manifestStatus) return send(options.manifestStatus, "gone");
      if (options.manifestBody !== undefined) return send(200, options.manifestBody);
      const packages =
        options.listed === false
          ? [
              {
                os: "linux",
                architecture: "x86_64",
                download: `${String(version)}/x.zip`,
                sha256: SHA,
              },
            ]
          : [{ os: "linux", architecture: "aarch64", download, sha256: SHA }];
      return send(200, JSON.stringify({ version, packages }));
    }
    if (req.url === "/stable/index.json") {
      const packages = options.indexed === false ? [] : [{ download, sha256: SHA }];
      return send(200, JSON.stringify({ versions: [{ version, packages }] }));
    }
    if (req.url === `/stable/${download}`) return send(options.packageStatus ?? 200);
    return send(404);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const { port } = server.address() as AddressInfo;
  return { base: `http://127.0.0.1:${port}/stable`, requests };
}

/** Runs scripts/kiro-cli-latest.mjs with our version `ours`, against Kiro's host as `options`. */
async function latest(ours: string, options: Host, baseOverride?: string) {
  const dir = tmp("latest");
  writeFileSync(join(dir, "kiro-cli.version"), `${ours}\n`);
  const { base, requests } = await host(options);
  const output = join(dir, "output");
  const summary = join(dir, "summary");
  const run = await node(LATEST, {
    KIRO_CLI_BASE_URL: baseOverride ?? base,
    KIRO_CLI_VERSION_FILE: join(dir, "kiro-cli.version"),
    GITHUB_OUTPUT: output,
    GITHUB_STEP_SUMMARY: summary,
  });
  const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");
  return { ...run, output: read(output), summary: read(summary), requests, dir };
}

describe("is there a newer kiro-cli", () => {
  it("says the same version is the latest, and opens nothing", async () => {
    const r = await latest("3.14.0", { version: "3.14.0" });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(
      "kiro-cli 3.14.0 is the latest, and it is the one we use: nothing to do.\n",
    );
    expect(r.output).toBe("outcome=same\ncurrent=3.14.0\nlatest=3.14.0\n");
    expect(r.summary).toContain("nothing to do");
    // Nothing newer: the package is not asked for.
    expect(r.requests).toEqual(["GET /stable/latest/manifest.json"]);
  });

  it("never goes back to an older version", async () => {
    const r = await latest("3.14.0", { version: "3.13.2" });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("3.13.2, which is older than ours (3.14.0): not going back");
    expect(r.output).toContain("outcome=older\n");
  });

  it("finds a newer minor version", async () => {
    const r = await latest("3.14.0", { version: "3.15.0" });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("kiro-cli 3.15.0 is a new minor version (ours is 3.14.0)");
    // What happens next is the pull request step's to say: it may find that main held it before.
    expect(r.stdout).toBe(
      "kiro-cli 3.15.0 is a new minor version (ours is 3.14.0), and it is served.\n",
    );
    expect(r.output).toBe("outcome=minor\ncurrent=3.14.0\nlatest=3.15.0\n");
    expect(r.summary).toContain("new minor version");
    expect(r.requests).toContain(`HEAD /stable/3.15.0/${PACKAGE}`);
  });

  it("finds a newer patch version", async () => {
    const r = await latest("3.14.0", { version: "3.14.1" });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("kiro-cli 3.14.1 is a new patch version (ours is 3.14.0)");
    expect(r.output).toBe("outcome=patch\ncurrent=3.14.0\nlatest=3.14.1\n");
  });

  it("finds a newer major version, which waits for a person", async () => {
    const r = await latest("3.14.0", { version: "4.0.0" });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("kiro-cli 4.0.0 is a new major version (ours is 3.14.0)");
    expect(r.stdout).toContain("A major version waits for a person.");
    expect(r.output).toBe("outcome=major\ncurrent=3.14.0\nlatest=4.0.0\n");
  });

  it("compares numbers, not text: 3.14.0 is newer than 3.9.0, and 3.9.0 is older than 3.14.0", async () => {
    const newer = await latest("3.9.0", { version: "3.14.0" });
    expect(newer.output).toBe("outcome=minor\ncurrent=3.9.0\nlatest=3.14.0\n");
    const older = await latest("3.14.0", { version: "3.9.0" });
    expect(older.output).toBe("outcome=older\ncurrent=3.14.0\nlatest=3.9.0\n");
    const patch = await latest("3.14.9", { version: "3.14.10" });
    expect(patch.output).toBe("outcome=patch\ncurrent=3.14.9\nlatest=3.14.10\n");
  });

  it.each([
    ["the package itself does not answer", { packageStatus: 403 }, "answered HTTP 403"],
    ["the manifest does not list the package", { listed: false }, `lists no ${PACKAGE}`],
    ["index.json does not list the package", { indexed: false }, `does not list ${PACKAGE}`],
  ] as const)(
    "calls a version that is not served yet no error: %s",
    async (_label, options, text) => {
      const r = await latest("3.14.0", { version: "3.15.0", ...options });
      expect(r.code).toBe(0);
      expect(r.stdout).toContain(
        "kiro-cli 3.15.0 is newer than ours (3.14.0), but it is not served yet",
      );
      expect(r.stdout).toContain(text);
      expect(r.stdout).toContain("The next run tries again.");
      expect(r.output).toBe("outcome=not-served\ncurrent=3.14.0\nlatest=3.15.0\n");
      expect(r.summary).toContain("not served yet");
    },
  );

  it("fails, and says what it read, when the manifest cannot be reached", async () => {
    // The address of a server that has been closed: nobody listens there any more.
    const { base } = await host({ version: "3.15.0" });
    await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
    const r = await latest("3.14.0", { version: "3.15.0" }, base);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`ERROR: ${base}/latest/manifest.json cannot be read: "`);
    expect(r.stderr).toContain("ECONNREFUSED");
    expect(r.output).toBe("");
    expect(r.summary).toContain("Error:");
  });

  it("fails, and says what it read, when the manifest answers an error", async () => {
    const r = await latest("3.14.0", { manifestStatus: 503 });
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/manifest\.json answered HTTP 503, which is not a manifest: "gone"/);
    expect(r.output).toBe("");
  });

  it.each([
    [
      "not JSON",
      { manifestBody: "<html>maintenance</html>" },
      'is not JSON. It begins: "<html>maintenance</html>"',
    ],
    ["no list of packages", { manifestBody: '{"version":"3.15.0"}' }, "has no list of packages"],
    ["a null body", { manifestBody: "null" }, "has no list of packages"],
  ] as const)("fails on a malformed manifest: %s", async (_label, options, text) => {
    const r = await latest("3.14.0", options);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(text);
    expect(r.output).toBe("");
  });

  it.each([
    ["two numbers", "3.15"],
    ["four numbers", "3.15.0.1"],
    ["a leading v", "v3.15.0"],
    ["a pre-release", "3.15.0-beta.1"],
    ["a build", "3.15.0+abc"],
    ["a trailing newline", "3.15.0\n"],
    ["spaces", " 3.15.0"],
    ["an empty string", ""],
    ["a number", 3.15],
    ["null", null],
    ["a list", ["3.15.0"]],
    ["a leading zero in the major part", "03.15.0"],
    ["a leading zero in the minor part", "3.015.0"],
    ["a leading zero in the patch part", "3.15.00"],
  ])("rejects a version that is %s, and runs nothing", async (_label, version) => {
    const r = await latest("3.14.0", { version });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('has a "version" that is not three plain numbers like 3.14.0');
    expect(r.output).toBe("");
    expect(r.requests).toEqual(["GET /stable/latest/manifest.json"]);
  });

  it("rejects a version with shell characters, shows it quoted, and runs nothing", async () => {
    const dir = tmp("shell");
    const pwned = join(dir, "pwned");
    for (const version of [
      `3.15.0; touch ${pwned}`,
      `$(touch ${pwned}).1.1`,
      `3.15.0\`touch ${pwned}\``,
      `3.15.0 && touch ${pwned}`,
      `3.15.0\n::set-output name=outcome::major`,
      `3.15.0\u001b[31m`,
    ]) {
      const r = await latest("3.14.0", { version });
      expect(r.code, version).toBe(1);
      expect(r.stderr).toContain('has a "version" that is not three plain numbers');
      // The value is shown in quotes, on the line of the message, in printable characters only.
      const message = r.stderr.split("\n").find((line) => line.startsWith("ERROR:")) ?? "";
      expect(message).toContain('is not three plain numbers like 3.14.0: "');
      expect(message).toMatch(/^[\x20-\x7e]+$/);
      expect(r.stderr).not.toMatch(/^::set-output/m);
      expect(r.stdout).toBe("");
      expect(r.output).toBe("");
      expect(r.summary).not.toMatch(/^::/m);
    }
    expect(existsSync(pwned)).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("fails when the file of our version is not a version, with the reader's message", async () => {
    const dir = tmp("badfile");
    writeFileSync(join(dir, "v"), "latest\n");
    const { base } = await host({ version: "3.15.0" });
    const r = await node(LATEST, {
      KIRO_CLI_BASE_URL: base,
      KIRO_CLI_VERSION_FILE: join(dir, "v"),
    });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("does not hold a kiro-cli version");
  });

  it("reads the real file of the repository through scripts/kiro-cli-version.sh", async () => {
    const ours = execFileSync("bash", [join(root, "scripts/kiro-cli-version.sh")], {
      encoding: "utf8",
    }).trim();
    const { base } = await host({ version: ours });
    const r = await node(LATEST, { KIRO_CLI_BASE_URL: base });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(`kiro-cli ${ours} is the latest`);
  });
});

// ---------------------------------------------------------------------------------------------
// The pull request: a bare repository as origin, and a fake gh.
// ---------------------------------------------------------------------------------------------

const FAKE_GH = `#!/usr/bin/env node
// A fake gh: records every call, and answers from the files of $FAKE_GH. pull.json is the pull
// request as GitHub holds it: turning auto-merge on or off changes it, as GitHub would.
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync, execSync } = require("node:child_process");
const dir = process.env.FAKE_GH;
const args = process.argv.slice(2);
const read = (name, fallback) => { try { return fs.readFileSync(path.join(dir, name), "utf8"); } catch { return fallback; } };
const has = (name) => fs.existsSync(path.join(dir, name));
// The branch as it is in origin when the call is made, to tell what came before a push.
let branch = null;
if (process.env.FAKE_ORIGIN) {
  try { branch = execFileSync("git", ["-C", process.env.FAKE_ORIGIN, "rev-parse", "--verify", "-q", "refs/heads/kiro-cli/version"], { encoding: "utf8" }).trim(); } catch { branch = ""; }
}
fs.appendFileSync(path.join(dir, "calls.jsonl"), JSON.stringify({ args, token: process.env.GH_TOKEN ?? null, repo: process.env.GH_REPO ?? null, branch }) + "\\n");
const die = (message, code = 1) => { process.stderr.write(message + "\\n"); process.exit(code); };
const pull = () => JSON.parse(read("pull.json", '{"auto_merge":null}'));
// stale-reads N: after a change, the next N reads of the pull request still see the old state, as a
// read of GitHub right after a write may.
const save = (p) => {
  const n = Number(read("stale-reads", "0"));
  if (n > 0) {
    fs.writeFileSync(path.join(dir, "stale.json"), read("pull.json", '{"auto_merge":null}'));
    fs.writeFileSync(path.join(dir, "stale-left"), String(n));
  }
  fs.writeFileSync(path.join(dir, "pull.json"), JSON.stringify(p));
};
const readPull = () => {
  const left = Number(read("stale-left", "0"));
  if (left > 0) {
    fs.writeFileSync(path.join(dir, "stale-left"), String(left - 1));
    return JSON.parse(read("stale.json", "{}"));
  }
  return pull();
};
const token = process.env.GH_TOKEN;
if (!token) die("gh: To use GitHub CLI in automation, set the GH_TOKEN environment variable.", 4);
if (token === "refused") die("gh: Bad credentials (HTTP 401)");
if (args[0] === "api") {
  let method = "GET"; let target = ""; const include = args.includes("--include");
  for (let i = 1; i < args.length; i++) {
    if (args[i] === "-X") method = args[++i];
    else if (args[i] === "-f") i++;
    else if (!args[i].startsWith("-")) target = args[i];
  }
  if (token === "noaccess" && target.includes("/pulls")) die("gh: Resource not accessible by personal access token (HTTP 403)");
  const hook = read("on-list", "");
  if (hook && /\\/pulls\\?state=open/.test(target)) execSync(hook, { stdio: "inherit" });
  let body = "{}";
  if (/\\/pulls\\?state=open/.test(target)) body = read("open.json", "[]");
  else if (/\\/pulls\\?state=closed/.test(target)) body = read("closed.json", "[]");
  else if (method === "POST" && /\\/pulls$/.test(target)) {
    if (has("post-error")) die(read("post-error", ""));
    fs.writeFileSync(path.join(dir, "pull.json"), JSON.stringify({ number: 12, auto_merge: null, merged: false, state: "open" }));
    body = JSON.stringify({ number: 12, html_url: "https://github.com/" + process.env.GH_REPO + "/pull/12" });
  } else if (method === "PATCH" && /\\/pulls\\/\\d+$/.test(target)) {
    if (has("patch-error")) die(read("patch-error", ""));
  } else if (/\\/pulls\\/\\d+$/.test(target) && method === "GET") body = JSON.stringify(readPull());
  const expiry = read("expiry", "");
  process.stdout.write((include ? "HTTP/2.0 200 OK\\n" + (expiry ? "github-authentication-token-expiration: " + expiry + "\\n" : "") + "\\n" : "") + body);
} else if (args[0] === "pr" && args[1] === "merge") {
  if (args.includes("--disable-auto")) {
    if (has("disable-error")) die(read("disable-error", ""));
    // disable-ignored: gh says nothing went wrong, and auto-merge is still on.
    if (!has("disable-ignored")) save({ ...pull(), auto_merge: null });
  } else {
    if (has("merge-error")) die(read("merge-error", ""));
    // merge-unknown N: the first N calls fail, as gh pr merge right after the POST may.
    const unknown = Number(read("merge-unknown", "0"));
    if (unknown > 0) {
      fs.writeFileSync(path.join(dir, "merge-unknown"), String(unknown - 1));
      die("GraphQL: Could not resolve to a PullRequest with the number of " + args[2] + ". (repository.pullRequest)");
    }
    // merge-now: the checks were green already, so GitHub merged at once.
    if (has("merge-now")) save({ ...pull(), auto_merge: null, merged: true, state: "closed" });
    else if (!has("merge-ignored")) save({ ...pull(), auto_merge: { merge_method: "rebase" } });
  }
} else {
  die("fake gh: unexpected call " + args.join(" "), 2);
}
`;

interface Call {
  args: string[];
  token: string | null;
  repo: string | null;
  /** The sha of the branch in origin when gh was called ("" when there was none). */
  branch: string | null;
}

function git(cwd: string, ...args: string[]): string {
  return gitAs({}, cwd, ...args);
}

function gitAs(identity: Record<string, string>, cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: tmpdir(),
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
      GIT_AUTHOR_NAME: "Alice",
      GIT_AUTHOR_EMAIL: "alice@example.test",
      GIT_COMMITTER_NAME: "Alice",
      GIT_COMMITTER_EMAIL: "alice@example.test",
      ...identity,
    },
  }).trim();
}

function world(current = "3.14.0") {
  const dir = tmp("pr");
  const origin = join(dir, "origin.git");
  const work = join(dir, "work");
  const bin = join(dir, "bin");
  const fake = join(dir, "fake");
  for (const d of [bin, fake]) mkdirSync(d);
  git(dir, "init", "--bare", "-q", "-b", "main", origin);
  git(dir, "clone", "-q", origin, work);
  mkdirSync(join(work, "packages/bridge"), { recursive: true });
  writeFileSync(join(work, FILE), `${current}\n`);
  writeFileSync(join(work, "README.md"), "kiro-remote\n");
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "initial");
  git(work, "push", "-q", "origin", "HEAD:refs/heads/main");
  writeFileSync(join(bin, "gh"), FAKE_GH);
  chmodSync(join(bin, "gh"), 0o755);
  const state = (name: string, value: unknown) =>
    writeFileSync(join(fake, name), typeof value === "string" ? value : JSON.stringify(value));

  /** A commit on main that sets the version file, as a merge or a person would. */
  function commitMain(version: string, subject = `build(bridge): use kiro-cli ${version}`) {
    const other = join(dir, `main-${Math.random().toString(36).slice(2)}`);
    git(dir, "clone", "-q", "-b", "main", origin, other);
    writeFileSync(join(other, FILE), `${version}\n`);
    git(other, "commit", "-q", "-am", subject);
    git(other, "push", "-q", "origin", "HEAD:refs/heads/main");
  }

  /** The branch of the workflow in origin, with one commit made by `who`. */
  function seedBranch(version: string, who: "bot" | "person" = "bot", subject?: string): string {
    const other = join(dir, `other-${Math.random().toString(36).slice(2)}`);
    git(dir, "clone", "-q", origin, other);
    git(other, "checkout", "-q", "-b", BRANCH, "origin/main");
    writeFileSync(join(other, FILE), `${version}\n`);
    git(other, "add", "-A");
    const name = who === "bot" ? "github-actions[bot]" : "Alice";
    const email = who === "bot" ? BOT : "alice@example.test";
    gitAs(
      {
        GIT_AUTHOR_NAME: name,
        GIT_AUTHOR_EMAIL: email,
        GIT_COMMITTER_NAME: name,
        GIT_COMMITTER_EMAIL: email,
      },
      other,
      "commit",
      "-q",
      "-m",
      subject ?? `build(bridge): use kiro-cli ${version}`,
    );
    git(other, "push", "-q", "origin", `HEAD:refs/heads/${BRANCH}`);
    return git(other, "rev-parse", "HEAD");
  }

  function openPull(sha: string, version: string, autoMerge: boolean, number = 5, draft = false) {
    const pull = {
      number,
      title: `build(bridge): use kiro-cli ${version}`,
      body: `<!-- kiro-cli-version: ${version} -->`,
      head: { sha, ref: BRANCH },
      draft,
      state: "open",
      merged: false,
      auto_merge: autoMerge ? { merge_method: "rebase" } : null,
    };
    state("open.json", [pull]);
    state("pull.json", pull);
  }

  function closedPull(version: string, merged = false) {
    state("closed.json", [
      {
        number: 4,
        title: `build(bridge): use kiro-cli ${version}`,
        body: `<!-- kiro-cli-version: ${version} -->`,
        merged_at: merged ? "2026-12-01T00:00:00Z" : null,
        head: { ref: BRANCH },
      },
    ]);
  }

  async function pr(next: string, outcome: string, extra: Record<string, string> = {}) {
    const run = await node(
      PR,
      {
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        FAKE_GH: fake,
        FAKE_ORIGIN: origin,
        GH_TOKEN: "the-token",
        GH_REPO: REPO,
        KIRO_CLI_NEW: next,
        KIRO_CLI_OUTCOME: outcome,
        RUN_URL: `https://github.com/${REPO}/actions/runs/777`,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_SYSTEM: "/dev/null",
        GITHUB_STEP_SUMMARY: join(dir, "summary"),
        // Reads after a write are tried again; no wait between the tries here.
        KIRO_CLI_READ_DELAY_MS: "0",
        ...extra,
      },
      work,
    );
    return {
      ...run,
      calls: calls(),
      summary: existsSync(join(dir, "summary")) ? readFileSync(join(dir, "summary"), "utf8") : "",
    };
  }

  function calls(): Call[] {
    const file = join(fake, "calls.jsonl");
    if (!existsSync(file)) return [];
    return readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  }

  const branchSha = () => {
    try {
      return git(origin, "rev-parse", `refs/heads/${BRANCH}`);
    } catch {
      return "";
    }
  };

  const pullNow = () => JSON.parse(readFileSync(join(fake, "pull.json"), "utf8"));

  return {
    dir,
    origin,
    work,
    fake,
    bin,
    state,
    commitMain,
    seedBranch,
    openPull,
    closedPull,
    pr,
    calls,
    branchSha,
    pullNow,
  };
}

const merges = (calls: Call[]) => calls.filter((c) => c.args[0] === "pr" && c.args[1] === "merge");
const writes = (calls: Call[]) =>
  calls.filter((c) => c.args[0] === "pr" || c.args.includes("POST") || c.args.includes("PATCH"));
function field(call: Call, name: string): string {
  const i = call.args.findIndex((a, n) => a === "-f" && call.args[n + 1]?.startsWith(`${name}=`));
  return i < 0 ? "" : (call.args[i + 1] as string).slice(name.length + 1);
}

describe("the pull request", () => {
  it("opens one for a new minor version: one commit by the bot, one line, auto-merge with rebase", async () => {
    const w = world("3.14.0");
    const r = await w.pr("3.15.0", "minor");
    expect(r.code, r.stderr).toBe(0);

    // The branch: made from main, one commit, one file, the bot's.
    const sha = w.branchSha();
    expect(sha).not.toBe("");
    expect(git(w.origin, "rev-list", "--count", `main..${BRANCH}`)).toBe("1");
    expect(git(w.origin, "merge-base", "main", BRANCH)).toBe(git(w.origin, "rev-parse", "main"));
    expect(git(w.origin, "diff", "--name-only", `main...${BRANCH}`)).toBe(FILE);
    expect(git(w.origin, "show", `${BRANCH}:${FILE}`)).toBe("3.15.0");
    expect(git(w.origin, "log", "-1", "--format=%an <%ae>", BRANCH)).toBe(
      `github-actions[bot] <${BOT}>`,
    );
    expect(git(w.origin, "log", "-1", "--format=%cn <%ce>", BRANCH)).toBe(
      `github-actions[bot] <${BOT}>`,
    );
    expect(git(w.origin, "log", "-1", "--format=%s", BRANCH)).toBe(
      "build(bridge): use kiro-cli 3.15.0",
    );
    // Main and the working tree are not touched.
    expect(git(w.origin, "show", `main:${FILE}`)).toBe("3.14.0");
    expect(git(w.work, "status", "--porcelain")).toBe("");
    expect(git(w.work, "worktree", "list").split("\n")).toHaveLength(1);

    // The pull request: title, body, branch and base.
    const post = r.calls.find((c) => c.args.includes("POST"));
    expect(post?.args[1]).toBe(`repos/${REPO}/pulls`);
    expect(field(post as Call, "title")).toBe("build(bridge): use kiro-cli 3.15.0");
    expect(field(post as Call, "head")).toBe(BRANCH);
    expect(field(post as Call, "base")).toBe("main");
    const body = field(post as Call, "body");
    expect(body).toContain("<!-- kiro-cli-version: 3.15.0 -->");
    expect(body).toContain("from **3.14.0** to **3.15.0**");
    expect(body).toContain("## What `ci` proves");
    expect(body).toContain("## What it does not prove");
    expect(body).toContain("a version that starts and answers these, and then breaks real turns");
    expect(body).toContain("## Going back");
    expect(body).toContain("echo 3.14.0 > packages/bridge/kiro-cli.version");
    expect(body).toContain(`https://github.com/${REPO}/actions/runs/777`);
    expect(body).toContain("Auto-merge (rebase) is turned on");

    // The token is the one of the run, in the environment of gh only.
    expect(r.calls.every((c) => c.token === "the-token" && c.repo === REPO)).toBe(true);
    expect(merges(r.calls).map((c) => c.args)).toEqual([
      ["pr", "merge", "12", "--auto", "--rebase", "--match-head-commit", sha],
    ]);
    expect(r.summary).toContain("Opened pull request #12 for kiro-cli 3.15.0");
  });

  it("opens one for a new patch version the same way", async () => {
    const w = world("3.14.0");
    const r = await w.pr("3.14.1", "patch");
    expect(r.code, r.stderr).toBe(0);
    expect(git(w.origin, "show", `${BRANCH}:${FILE}`)).toBe("3.14.1");
    expect(merges(r.calls)).toHaveLength(1);
    expect(merges(r.calls)[0]?.args).toContain("--auto");
  });

  it("opens one for a new major version, with no auto-merge, and says a person decides", async () => {
    const w = world("3.14.0");
    const r = await w.pr("4.0.0", "major");
    expect(r.code, r.stderr).toBe(0);
    expect(git(w.origin, "show", `${BRANCH}:${FILE}`)).toBe("4.0.0");
    const post = r.calls.find((c) => c.args.includes("POST")) as Call;
    expect(field(post, "title")).toBe("build(bridge): use kiro-cli 4.0.0");
    const body = field(post, "body");
    expect(body).toContain("## A person decides");
    expect(body).toContain("**major** version (3.14.0 to 4.0.0)");
    expect(body).toContain("Auto-merge is **not** turned on");
    expect(body).not.toContain("Auto-merge (rebase) is turned on");
    expect(merges(r.calls)).toEqual([]);
    expect(r.summary).toContain("a person decides");
  });

  it("leaves an open pull request for the same version alone, and does not push", async () => {
    const w = world("3.14.0");
    const sha = w.seedBranch("3.15.0");
    w.openPull(sha, "3.15.0", true);
    const r = await w.pr("3.15.0", "minor");
    expect(r.code, r.stderr).toBe(0);
    expect(w.branchSha()).toBe(sha);
    expect(writes(r.calls)).toEqual([]);
    expect(r.summary).toContain("Pull request #5 is open for kiro-cli 3.15.0 already");
    expect(r.summary).toContain("Auto-merge is on for pull request #5 already");
  });

  it("turns auto-merge on for an open pull request for the same version that has it off", async () => {
    const w = world("3.14.0");
    const sha = w.seedBranch("3.15.0");
    w.openPull(sha, "3.15.0", false);
    const r = await w.pr("3.15.0", "minor");
    expect(r.code, r.stderr).toBe(0);
    expect(w.branchSha()).toBe(sha);
    expect(r.calls.filter((c) => c.args.includes("PATCH") || c.args.includes("POST"))).toEqual([]);
    expect(merges(r.calls).map((c) => c.args)).toEqual([
      ["pr", "merge", "5", "--auto", "--rebase", "--match-head-commit", sha],
    ]);
  });

  it("moves an open pull request for an older version to the new one: branch, title and body", async () => {
    const w = world("3.14.0");
    const old = w.seedBranch("3.14.1");
    w.openPull(old, "3.14.1", true);
    const r = await w.pr("3.15.0", "minor");
    expect(r.code, r.stderr).toBe(0);

    const sha = w.branchSha();
    expect(sha).not.toBe(old);
    expect(git(w.origin, "rev-list", "--count", `main..${BRANCH}`)).toBe("1");
    expect(git(w.origin, "show", `${BRANCH}:${FILE}`)).toBe("3.15.0");
    expect(git(w.origin, "log", "-1", "--format=%s", BRANCH)).toBe(
      "build(bridge): use kiro-cli 3.15.0",
    );
    expect(r.calls.some((c) => c.args.includes("POST"))).toBe(false);
    const patch = r.calls.find((c) => c.args.includes("PATCH")) as Call;
    expect(patch.args[1]).toBe(`repos/${REPO}/pulls/5`);
    expect(field(patch, "title")).toBe("build(bridge): use kiro-cli 3.15.0");
    expect(field(patch, "body")).toContain("from **3.14.0** to **3.15.0**");
    // A branch that was made again gets auto-merge off, then on for its new head.
    expect(merges(r.calls).map((c) => c.args)).toEqual([
      ["pr", "merge", "5", "--disable-auto"],
      ["pr", "merge", "5", "--auto", "--rebase", "--match-head-commit", sha],
    ]);
    expect(r.summary).toContain("moved from kiro-cli 3.14.1 to 3.15.0");
  });

  it("does not open again a pull request that a person closed for that version", async () => {
    const w = world("3.14.0");
    w.closedPull("3.15.0");
    const r = await w.pr("3.15.0", "minor");
    expect(r.code, r.stderr).toBe(0);
    expect(w.branchSha()).toBe("");
    expect(writes(r.calls)).toEqual([]);
    expect(r.summary).toContain("Pull request #4 for kiro-cli 3.15.0 was closed without a merge");
  });

  it("opens one for a newer version after a person closed the one for the version before", async () => {
    const w = world("3.14.0");
    // The closed pull request's branch is still there, with the bot's commit.
    const old = w.seedBranch("3.15.0");
    w.closedPull("3.15.0");
    const r = await w.pr("3.15.1", "minor");
    expect(r.code, r.stderr).toBe(0);
    expect(w.branchSha()).not.toBe(old);
    expect(git(w.origin, "show", `${BRANCH}:${FILE}`)).toBe("3.15.1");
    expect(git(w.origin, "rev-list", "--count", `main..${BRANCH}`)).toBe("1");
    expect(r.calls.some((c) => c.args.includes("POST"))).toBe(true);
    expect(merges(r.calls)).toHaveLength(1);
  });

  it("does not overwrite a person's commit on the branch, and says so", async () => {
    const w = world("3.14.0");
    const sha = w.seedBranch("3.14.1", "person", "fix: try 3.14.1 with my change");
    w.openPull(sha, "3.14.1", true);
    const r = await w.pr("3.15.0", "minor");
    expect(r.code, r.stderr).toBe(0);
    expect(w.branchSha()).toBe(sha);
    expect(writes(r.calls)).toEqual([]);
    expect(r.stderr).toContain(
      `The branch ${BRANCH} has a commit that github-actions[bot] did not make`,
    );
    expect(r.stderr).toContain("by Alice");
    expect(r.summary).toContain("did not make");
    // With an open pull request it is a warning: say what ends it.
    expect(r.stderr).toContain(
      "Merge it, or delete the branch; closing the pull request is not enough.",
    );
    expect(r.stderr).not.toContain("closes");
  });

  it("ends red when the branch holds a person's commit and no pull request is open for it", async () => {
    const w = world("3.14.0");
    const sha = w.seedBranch("3.14.1", "person", "fix: try 3.14.1 with my change");
    // The person's pull request was closed: the commit stays, and upgrades have stopped.
    const r = await w.pr("3.15.0", "minor");
    expect(r.code).toBe(1);
    expect(w.branchSha()).toBe(sha);
    expect(writes(r.calls)).toEqual([]);
    expect(r.stderr).toMatch(
      /^ERROR: The branch kiro-cli\/version has a commit that github-actions\[bot\] did not make/m,
    );
    expect(r.stderr).toContain(
      "No pull request is open for it, so no version is proposed until a person acts.",
    );
    expect(r.stderr).toContain(
      "Merge it, or delete the branch; closing the pull request is not enough.",
    );
  });

  it("does not overwrite a person's commit on top of the bot's, nor a bot commit that changes more", async () => {
    const w = world("3.14.0");
    const bot = w.seedBranch("3.14.1");
    const other = join(w.dir, "alice");
    git(w.dir, "clone", "-q", "-b", BRANCH, w.origin, other);
    writeFileSync(join(other, "README.md"), "changed by a person\n");
    git(other, "commit", "-q", "-am", "docs: add a note");
    git(other, "push", "-q", "origin", `HEAD:refs/heads/${BRANCH}`);
    const sha = w.branchSha();
    expect(sha).not.toBe(bot);
    // No open pull request: nothing will ever be proposed while the commit is there, so it is red.
    const r = await w.pr("3.15.0", "minor");
    expect(r.code).toBe(1);
    expect(w.branchSha()).toBe(sha);
    expect(writes(r.calls)).toEqual([]);
    expect(r.stderr).toContain("did not make");
  });

  it("does not replace the branch when a person pushes between the read and the push", async () => {
    const w = world("3.14.0");
    const old = w.seedBranch("3.14.1");
    w.openPull(old, "3.14.1", true);
    // A person pushes while the script waits for GitHub's answer about the pull request.
    const person = join(w.dir, "person");
    git(w.dir, "clone", "-q", "-b", BRANCH, w.origin, person);
    writeFileSync(join(person, "README.md"), "a person was here\n");
    git(person, "commit", "-q", "-am", "docs: a note");
    w.state("on-list", `git -C '${person}' push -q origin HEAD:refs/heads/${BRANCH}`);
    const theirs = git(person, "rev-parse", "HEAD");
    const r = await w.pr("3.15.0", "minor");
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("ERROR: git push failed");
    expect(w.branchSha()).toBe(theirs);
    // Auto-merge went off before the push (and stays off); nothing else was written.
    expect(writes(r.calls).map((c) => c.args)).toEqual([["pr", "merge", "5", "--disable-auto"]]);
    expect(w.pullNow().auto_merge).toBeNull();
  });

  it("turns auto-merge off for a major version after a minor one that had it on", async () => {
    const w = world("3.14.0");
    const sha = w.seedBranch("3.15.0");
    w.openPull(sha, "3.15.0", true);
    const r = await w.pr("4.0.0", "major");
    expect(r.code, r.stderr).toBe(0);
    expect(git(w.origin, "show", `${BRANCH}:${FILE}`)).toBe("4.0.0");
    const patch = r.calls.find((c) => c.args.includes("PATCH")) as Call;
    expect(field(patch, "body")).toContain("## A person decides");
    expect(merges(r.calls).map((c) => c.args)).toEqual([["pr", "merge", "5", "--disable-auto"]]);
    expect(merges(r.calls).some((c) => c.args.includes("--auto"))).toBe(false);
    expect(r.summary).toContain("Auto-merge is turned off on pull request #5");
  });

  it("turns auto-merge off for a major version whose pull request has it on, and nothing else", async () => {
    const w = world("3.14.0");
    const sha = w.seedBranch("4.0.0");
    w.openPull(sha, "4.0.0", true);
    const r = await w.pr("4.0.0", "major");
    expect(r.code, r.stderr).toBe(0);
    expect(w.branchSha()).toBe(sha);
    expect(merges(r.calls).map((c) => c.args)).toEqual([["pr", "merge", "5", "--disable-auto"]]);
  });

  it("fails and says which setting is missing when auto-merge is refused, and the pull request stays", async () => {
    const w = world("3.14.0");
    w.state(
      "merge-error",
      "GraphQL: Auto merge is not allowed for this repository (enablePullRequestAutoMerge)",
    );
    const r = await w.pr("3.15.0", "minor");
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(
      "Auto-merge could not be turned on for pull request #12, which stays open",
    );
    expect(r.stderr).toContain("Auto merge is not allowed for this repository");
    expect(r.stderr).toContain('"Allow auto-merge" is on');
    expect(r.stderr).toContain("the ruleset for main requires the check ci");
    // The pull request was opened, and nothing closed it.
    expect(r.calls.some((c) => c.args.includes("POST"))).toBe(true);
    expect(r.calls.some((c) => c.args[0] === "pr" && c.args[1] === "close")).toBe(false);
    expect(w.branchSha()).not.toBe("");
    expect(r.summary).toContain("Error:");
  });

  it("leaves a pull request for a newer version than the one asked for alone", async () => {
    const w = world("3.14.0");
    const sha = w.seedBranch("3.16.0");
    w.openPull(sha, "3.16.0", true);
    const r = await w.pr("3.15.0", "minor");
    expect(r.code, r.stderr).toBe(0);
    expect(w.branchSha()).toBe(sha);
    expect(writes(r.calls)).toEqual([]);
  });

  it("does nothing when main already holds that version or a newer one", async () => {
    const w = world("3.15.0");
    const r = await w.pr("3.15.0", "minor");
    expect(r.code, r.stderr).toBe(0);
    expect(r.calls).toEqual([]);
    expect(w.branchSha()).toBe("");
  });

  it.each([
    ["a version with shell characters", { KIRO_CLI_NEW: "3.15.0; touch pwned" }],
    ["a version with a leading zero", { KIRO_CLI_NEW: "03.15.0" }],
    ["an outcome that is not one", { KIRO_CLI_OUTCOME: "minor; touch pwned" }],
    ["a repository that is not owner/name", { GH_REPO: "x; touch pwned" }],
    ["a branch with a dot-dot", { KIRO_CLI_BRANCH: "a/../b" }],
    ["a remote with a space", { KIRO_CLI_REMOTE: "origin --upload-pack=x" }],
  ])("refuses %s before it runs anything", async (_label, extra) => {
    const w = world("3.14.0");
    const r = await w.pr("3.15.0", "minor", extra);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/^ERROR: /m);
    expect(existsSync(join(w.work, "pwned"))).toBe(false);
    expect(r.calls).toEqual([]);
    expect(w.branchSha()).toBe("");
  });
});

describe("a version that main held before", () => {
  it("is not proposed again after it was merged and reverted, and the run ends green", async () => {
    const w = world("3.13.0");
    w.commitMain("3.14.0");
    w.commitMain("3.13.0", 'Revert "build(bridge): use kiro-cli 3.14.0"');
    w.closedPull("3.14.0", true);
    const r = await w.pr("3.14.0", "minor");
    expect(r.code, r.stderr).toBe(0);
    expect(w.branchSha()).toBe("");
    expect(writes(r.calls)).toEqual([]);
    expect(r.stdout).toMatch(
      /^main held kiro-cli 3\.14\.0 before \(commit [0-9a-f]{12}\) and holds 3\.13\.0 now: 3\.14\.0 is not proposed again\. A later version is\.$/m,
    );
    expect(r.summary).toContain("is not proposed again");
  });

  it("does not stop a newer version after a revert", async () => {
    const w = world("3.13.0");
    w.commitMain("3.14.0");
    w.commitMain("3.13.0", 'Revert "build(bridge): use kiro-cli 3.14.0"');
    const r = await w.pr("3.15.0", "minor");
    expect(r.code, r.stderr).toBe(0);
    expect(git(w.origin, "show", `${BRANCH}:${FILE}`)).toBe("3.15.0");
    expect(r.calls.some((c) => c.args.includes("POST"))).toBe(true);
    // The body says what main holds now: 3.13.0.
    const post = r.calls.find((c) => c.args.includes("POST")) as Call;
    expect(field(post, "body")).toContain("from **3.13.0** to **3.15.0**");
  });

  it("is not proposed again when a person moved it by hand and moved it back", async () => {
    const w = world("3.14.0");
    w.commitMain("3.15.0", "build(bridge): try kiro-cli 3.15.0");
    w.commitMain("3.14.0", "build(bridge): back to kiro-cli 3.14.0, 3.15.0 breaks turns");
    const r = await w.pr("3.15.0", "minor");
    expect(r.code, r.stderr).toBe(0);
    expect(w.branchSha()).toBe("");
    expect(writes(r.calls)).toEqual([]);
    expect(r.stdout).toContain("main held kiro-cli 3.15.0 before");
  });

  it("turns auto-merge off, and confirms it, on an open pull request of the workflow for such a version", async () => {
    const w = world("3.13.0");
    w.commitMain("3.14.0");
    w.commitMain("3.13.0");
    const sha = w.seedBranch("3.14.0");
    w.openPull(sha, "3.14.0", true);
    const r = await w.pr("3.14.0", "minor");
    expect(r.code, r.stderr).toBe(0);
    expect(w.branchSha()).toBe(sha);
    expect(merges(r.calls).map((c) => c.args)).toEqual([["pr", "merge", "5", "--disable-auto"]]);
    expect(r.calls.some((c) => c.args.includes("PATCH") || c.args.includes("POST"))).toBe(false);
    expect(w.pullNow().auto_merge).toBeNull();
    expect(r.stdout).toContain("is not proposed again");
    expect(r.stdout).toContain(
      "Auto-merge is turned off on pull request #5, and read back as off: main held kiro-cli 3.14.0 before and left it",
    );
  });

  it("says that auto-merge is off on such a pull request when it is off already", async () => {
    const w = world("3.13.0");
    w.commitMain("3.14.0");
    w.commitMain("3.13.0");
    const sha = w.seedBranch("3.14.0");
    w.openPull(sha, "3.14.0", false);
    const r = await w.pr("3.14.0", "minor");
    expect(r.code, r.stderr).toBe(0);
    expect(writes(r.calls)).toEqual([]);
    expect(r.stdout).toContain(
      "Pull request #5 is for kiro-cli 3.14.0, and auto-merge is off on it.",
    );
  });

  it("finds a version that only a merged side branch held (git log --full-history)", async () => {
    const w = world("3.14.0");
    // A side branch moves to 3.15.0 and back, and is merged with a merge commit: the file on the
    // merge is the same as on main, so git log without --full-history passes over the side branch.
    const side = join(w.dir, "side");
    git(w.dir, "clone", "-q", "-b", "main", w.origin, side);
    git(side, "checkout", "-q", "-b", "side");
    writeFileSync(join(side, FILE), "3.15.0\n");
    git(side, "commit", "-q", "-am", "build(bridge): try kiro-cli 3.15.0");
    writeFileSync(join(side, FILE), "3.14.0\n");
    git(side, "commit", "-q", "-am", "build(bridge): back to kiro-cli 3.14.0");
    git(side, "checkout", "-q", "main");
    writeFileSync(join(side, "README.md"), "moved on\n");
    git(side, "commit", "-q", "-am", "docs: a note");
    git(side, "merge", "-q", "--no-ff", "--no-edit", "side");
    git(side, "push", "-q", "origin", "HEAD:refs/heads/main");
    expect(git(w.origin, "log", "--format=%s", "main", "--", FILE)).not.toContain(
      "try kiro-cli 3.15.0",
    );
    const r = await w.pr("3.15.0", "minor");
    expect(r.code, r.stderr).toBe(0);
    expect(w.branchSha()).toBe("");
    expect(r.stdout).toContain("main held kiro-cli 3.15.0 before");
  });

  it("stops in a shallow clone, where the history of the file cannot be read", async () => {
    const w = world("3.13.0");
    w.commitMain("3.14.0");
    w.commitMain("3.13.0");
    const shallow = join(w.dir, "shallow");
    git(w.dir, "clone", "-q", "--depth", "1", `file://${w.origin}`, shallow);
    expect(git(shallow, "rev-parse", "--is-shallow-repository")).toBe("true");
    const r = await node(
      PR,
      {
        PATH: `${w.bin}:${process.env.PATH ?? ""}`,
        FAKE_GH: w.fake,
        GH_TOKEN: "the-token",
        GH_REPO: REPO,
        KIRO_CLI_NEW: "3.14.0",
        KIRO_CLI_OUTCOME: "minor",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_SYSTEM: "/dev/null",
        KIRO_CLI_READ_DELAY_MS: "0",
      },
      shallow,
    );
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("the clone is shallow");
    expect(r.stderr).toContain("fetch-depth: 0");
    expect(w.branchSha()).toBe("");
  });
});

describe("a major version never keeps auto-merge", () => {
  it("turns auto-merge off, and confirms it, before it pushes or edits the pull request", async () => {
    const w = world("3.14.0");
    const old = w.seedBranch("3.15.0");
    w.openPull(old, "3.15.0", true);
    const r = await w.pr("4.0.0", "major");
    expect(r.code, r.stderr).toBe(0);
    const disable = r.calls.findIndex((c) => c.args.includes("--disable-auto"));
    const confirm = r.calls.findIndex(
      (c, i) => i > disable && c.args[1] === `repos/${REPO}/pulls/5` && !c.args.includes("PATCH"),
    );
    const patch = r.calls.findIndex((c) => c.args.includes("PATCH"));
    expect(disable).toBeGreaterThanOrEqual(0);
    expect(confirm).toBeGreaterThan(disable);
    expect(patch).toBeGreaterThan(confirm);
    // The branch was still the old one when auto-merge went off, and when it was read back.
    expect(r.calls[disable]?.branch).toBe(old);
    expect(r.calls[confirm]?.branch).toBe(old);
    expect(r.calls[patch]?.branch).not.toBe(old);
    expect(w.pullNow().auto_merge).toBeNull();
    expect(merges(r.calls).some((c) => c.args.includes("--auto"))).toBe(false);
  });

  it("stops without pushing when turning auto-merge off fails", async () => {
    const w = world("3.14.0");
    const old = w.seedBranch("3.15.0");
    w.openPull(old, "3.15.0", true);
    w.state("disable-error", "GraphQL: Something went wrong (disablePullRequestAutoMerge)");
    const r = await w.pr("4.0.0", "major");
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("Auto-merge of pull request #5 could not be turned off");
    expect(r.stderr).toContain("nothing was pushed");
    expect(w.branchSha()).toBe(old);
    expect(r.calls.some((c) => c.args.includes("PATCH"))).toBe(false);
  });

  it("stops without pushing when auto-merge is still on after it was turned off", async () => {
    const w = world("3.14.0");
    const old = w.seedBranch("3.15.0");
    w.openPull(old, "3.15.0", true);
    w.state("disable-ignored", "");
    const r = await w.pr("4.0.0", "major");
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("Auto-merge of pull request #5 is still on");
    expect(w.branchSha()).toBe(old);
    expect(r.calls.some((c) => c.args.includes("PATCH"))).toBe(false);
  });

  it("leaves auto-merge off when editing the pull request fails after the push", async () => {
    const w = world("3.14.0");
    const old = w.seedBranch("3.15.0");
    w.openPull(old, "3.15.0", true);
    w.state("patch-error", "gh: Validation Failed (HTTP 422)");
    const r = await w.pr("4.0.0", "major");
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("ERROR:");
    expect(w.pullNow().auto_merge).toBeNull();
    expect(merges(r.calls).map((c) => c.args)).toEqual([["pr", "merge", "5", "--disable-auto"]]);
  });

  it("also turns auto-merge off before the push when a minor version moves", async () => {
    const w = world("3.14.0");
    const old = w.seedBranch("3.14.1");
    w.openPull(old, "3.14.1", true);
    w.state("patch-error", "gh: Validation Failed (HTTP 422)");
    const r = await w.pr("3.15.0", "minor");
    expect(r.code).toBe(1);
    // The new commit is pushed, the edit failed: nothing merges it until a run turns it on again.
    expect(w.pullNow().auto_merge).toBeNull();
    expect(merges(r.calls).some((c) => c.args.includes("--auto"))).toBe(false);
  });
});

describe("the kind of version", () => {
  it.each([
    ["minor called major", "3.15.0", "major", "minor"],
    ["major called minor", "4.0.0", "minor", "major"],
    ["patch called minor", "3.14.1", "minor", "patch"],
  ])("stops when KIRO_CLI_OUTCOME disagrees with the versions: %s", async (_l, next, said, is) => {
    const w = world("3.14.0");
    const r = await w.pr(next, said);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(
      `KIRO_CLI_OUTCOME is ${said}, but 3.14.0 to ${next} is a ${is} version`,
    );
    expect(r.calls).toEqual([]);
    expect(w.branchSha()).toBe("");
  });
});

describe("an open pull request whose title or body is of an older version", () => {
  it("is repaired before auto-merge is looked at", async () => {
    const w = world("3.14.0");
    // A run pushed 3.15.0 and failed before the edit: the pull request still says 3.14.1.
    const sha = w.seedBranch("3.15.0");
    w.openPull(sha, "3.14.1", false);
    const r = await w.pr("3.15.0", "minor");
    expect(r.code, r.stderr).toBe(0);
    expect(w.branchSha()).toBe(sha);
    const patch = r.calls.findIndex((c) => c.args.includes("PATCH"));
    const merge = r.calls.findIndex((c) => c.args.includes("--auto"));
    expect(patch).toBeGreaterThanOrEqual(0);
    expect(merge).toBeGreaterThan(patch);
    // Nothing read auto-merge before the repair.
    const firstRead = r.calls.findIndex(
      (c) => c.args[0] === "api" && c.args[1] === `repos/${REPO}/pulls/5` && c.args.length === 2,
    );
    expect(firstRead).toBeGreaterThan(patch);
    expect(field(r.calls[patch] as Call, "title")).toBe("build(bridge): use kiro-cli 3.15.0");
    expect(field(r.calls[patch] as Call, "body")).toContain("<!-- kiro-cli-version: 3.15.0 -->");
    expect(r.stdout).toContain(
      "Pull request #5 said an older version: its title and body are repaired.",
    );
  });

  it("leaves a title a person changed alone while the body holds the marker of this version", async () => {
    const w = world("3.14.0");
    const sha = w.seedBranch("3.15.0");
    w.openPull(sha, "3.15.0", false);
    const pull = w.pullNow();
    const retitled = {
      ...pull,
      title: "kiro-cli 3.15.0: wait for the release notes",
      body: `${pull.body}\n\nNotes from a person: read the changelog first.`,
    };
    w.state("open.json", [retitled]);
    w.state("pull.json", retitled);
    const r = await w.pr("3.15.0", "minor");
    expect(r.code, r.stderr).toBe(0);
    expect(r.calls.some((c) => c.args.includes("PATCH"))).toBe(false);
    expect(r.stdout).not.toContain("its title and body are repaired");
    // Auto-merge is handled as before: off, so it is turned on for the branch's commit.
    expect(merges(r.calls).map((c) => c.args)).toEqual([
      ["pr", "merge", "5", "--auto", "--rebase", "--match-head-commit", sha],
    ]);
    expect(w.pullNow().title).toBe("kiro-cli 3.15.0: wait for the release notes");
  });

  it("leaves a title and body that are right alone", async () => {
    const w = world("3.14.0");
    const sha = w.seedBranch("3.15.0");
    w.openPull(sha, "3.15.0", true);
    const r = await w.pr("3.15.0", "minor");
    expect(r.code, r.stderr).toBe(0);
    expect(r.calls.some((c) => c.args.includes("PATCH"))).toBe(false);
  });
});

describe("a read right after a write", () => {
  it("tries gh pr merge again when GitHub does not know the new pull request yet", async () => {
    const w = world("3.14.0");
    w.state("merge-unknown", "1");
    const r = await w.pr("3.15.0", "minor");
    expect(r.code, r.stderr).toBe(0);
    expect(merges(r.calls).filter((c) => c.args.includes("--auto"))).toHaveLength(2);
    expect(r.stdout).toContain("Auto-merge (rebase) is turned on for pull request #12");
  });

  it("fails when gh pr merge never finds the pull request", async () => {
    const w = world("3.14.0");
    w.state("merge-unknown", "99");
    const r = await w.pr("3.15.0", "minor");
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(
      "Auto-merge could not be turned on for pull request #12, which stays open",
    );
    expect(merges(r.calls).filter((c) => c.args.includes("--auto")).length).toBeGreaterThan(2);
  });

  it("reads auto-merge back again when the first read still has the old state", async () => {
    const w = world("3.14.0");
    w.state("stale-reads", "1");
    const r = await w.pr("3.15.0", "minor");
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("Auto-merge (rebase) is turned on for pull request #12");
  });

  it("fails closed when auto-merge never reads back as on", async () => {
    const w = world("3.14.0");
    w.state("stale-reads", "99");
    const r = await w.pr("3.15.0", "minor");
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(
      "Auto-merge is not on for pull request #12 after gh pr merge --auto",
    );
  });

  it("reads auto-merge back as off when the first read after --disable-auto is late", async () => {
    const w = world("3.14.0");
    const old = w.seedBranch("3.15.0");
    w.openPull(old, "3.15.0", true);
    w.state("stale-reads", "1");
    const r = await w.pr("4.0.0", "major");
    expect(r.code, r.stderr).toBe(0);
    expect(w.pullNow().auto_merge).toBeNull();
    expect(git(w.origin, "show", `${BRANCH}:${FILE}`)).toBe("4.0.0");
  });

  it("stops without pushing when auto-merge never reads back as off", async () => {
    const w = world("3.14.0");
    const old = w.seedBranch("3.15.0");
    w.openPull(old, "3.15.0", true);
    w.state("stale-reads", "99");
    const r = await w.pr("4.0.0", "major");
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("Auto-merge of pull request #5 is still on");
    expect(w.branchSha()).toBe(old);
  });

  it("waits the given delay between tries", async () => {
    const w = world("3.14.0");
    w.state("stale-reads", "2");
    const started = Date.now();
    const r = await w.pr("3.15.0", "minor", { KIRO_CLI_READ_DELAY_MS: "300" });
    expect(r.code, r.stderr).toBe(0);
    expect(Date.now() - started).toBeGreaterThanOrEqual(600);
  });
});

describe("a draft holds the pull request", () => {
  it("leaves a draft for the same version alone, and does not turn auto-merge on", async () => {
    const w = world("3.14.0");
    const sha = w.seedBranch("3.15.0");
    w.openPull(sha, "3.15.0", false, 5, true);
    const r = await w.pr("3.15.0", "minor");
    expect(r.code, r.stderr).toBe(0);
    expect(writes(r.calls)).toEqual([]);
    expect(w.branchSha()).toBe(sha);
    expect(r.stdout).toContain(
      "Pull request #5 is a draft: a person holds it, and it is left alone. Mark it ready for review to let the workflow move it and merge it.",
    );
  });

  it("does not move a draft to a newer version", async () => {
    const w = world("3.14.0");
    const sha = w.seedBranch("3.14.1");
    w.openPull(sha, "3.14.1", false, 5, true);
    const r = await w.pr("3.15.0", "minor");
    expect(r.code, r.stderr).toBe(0);
    expect(writes(r.calls)).toEqual([]);
    expect(w.branchSha()).toBe(sha);
    expect(r.stdout).toContain("is a draft");
    expect(r.stdout).toContain("not moved to kiro-cli 3.15.0");
  });
});

describe("what gh pr merge --auto did", () => {
  it("says that the pull request was merged at once when its checks were already green", async () => {
    const w = world("3.14.0");
    const sha = w.seedBranch("3.15.0");
    w.openPull(sha, "3.15.0", false);
    w.state("merge-now", "");
    const r = await w.pr("3.15.0", "minor");
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain(
      `Pull request #5 was merged at once (commit ${sha.slice(0, 12)}): its checks were green already.`,
    );
    expect(r.stdout).not.toContain("Auto-merge (rebase) is turned on");
  });

  it("says that auto-merge is on only after reading it back", async () => {
    const w = world("3.14.0");
    const r = await w.pr("3.15.0", "minor");
    expect(r.code, r.stderr).toBe(0);
    const merge = r.calls.findIndex((c) => c.args.includes("--auto"));
    expect(r.calls[merge + 1]?.args).toEqual(["api", `repos/${REPO}/pulls/12`]);
    expect(r.stdout).toContain("Auto-merge (rebase) is turned on for pull request #12");
  });

  it("fails when gh says nothing went wrong and auto-merge is not on", async () => {
    const w = world("3.14.0");
    w.state("merge-ignored", "");
    const r = await w.pr("3.15.0", "minor");
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(
      "Auto-merge is not on for pull request #12 after gh pr merge --auto",
    );
  });
});

describe("a write that the token may not make", () => {
  it("names Contents: Read and write when the push is refused", async () => {
    const w = world("3.14.0");
    const hook = join(w.origin, "hooks", "pre-receive");
    writeFileSync(
      hook,
      "#!/bin/sh\\necho 'Permission to nikovirtala/kiro-remote.git denied to someone.' >&2\\nexit 1\\n",
    );
    chmodSync(hook, 0o755);
    const r = await w.pr("3.15.0", "minor");
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(
      "could not push kiro-cli/version: a token without Contents: Read and write is refused here",
    );
    expect(r.calls.some((c) => c.args.includes("POST"))).toBe(false);
  });

  it("names Pull requests: Read and write when opening the pull request is refused", async () => {
    const w = world("3.14.0");
    w.state("post-error", "gh: Resource not accessible by personal access token (HTTP 403)");
    const r = await w.pr("3.15.0", "minor");
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("Pull requests: Read and write");
    expect(r.stderr).toContain("KIRO_CLI_VERSION_TOKEN");
  });

  it("names the token, not a setting, when GitHub refuses auto-merge to the token", async () => {
    const w = world("3.14.0");
    w.state(
      "merge-error",
      "GraphQL: Resource not accessible by personal access token (enablePullRequestAutoMerge)",
    );
    const r = await w.pr("3.15.0", "minor");
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("GitHub refused auto-merge to the token in KIRO_CLI_VERSION_TOKEN");
    expect(r.stderr).toContain("X-Accepted-GitHub-Permissions");
    expect(r.stderr).not.toContain('"Allow auto-merge" is on');
  });
});

describe("how git gets the token", () => {
  /**
   * origin over HTTP, as GitHub serves it: git http-backend behind a server that answers 401 until
   * the request carries the token as the password of x-access-token.
   */
  async function httpOrigin(bare: string, secret: string) {
    const seen: Array<{ method: string; url: string; auth: string }> = [];
    const backend = join(
      execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(),
      "git-http-backend",
    );
    const expected = `Basic ${Buffer.from(`x-access-token:${secret}`).toString("base64")}`;
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const auth = String(req.headers.authorization ?? "");
        seen.push({ method: req.method ?? "", url: req.url ?? "", auth });
        if (auth !== expected) {
          res.writeHead(401, { "www-authenticate": 'Basic realm="GitHub"' });
          res.end();
          return;
        }
        const url = new URL(req.url ?? "/", "http://localhost");
        const body = Buffer.concat(chunks);
        const child = execFile(
          backend,
          [],
          {
            encoding: "buffer",
            maxBuffer: 64 * 1024 * 1024,
            env: {
              PATH: process.env.PATH ?? "",
              GIT_PROJECT_ROOT: join(bare, ".."),
              GIT_HTTP_EXPORT_ALL: "1",
              REMOTE_USER: "x-access-token",
              REQUEST_METHOD: req.method ?? "GET",
              PATH_INFO: url.pathname,
              QUERY_STRING: url.search.slice(1),
              CONTENT_TYPE: String(req.headers["content-type"] ?? ""),
              CONTENT_LENGTH: String(body.length),
              HTTP_CONTENT_ENCODING: String(req.headers["content-encoding"] ?? ""),
              GIT_PROTOCOL: String(req.headers["git-protocol"] ?? ""),
            },
          },
          (_error, stdout) => {
            const out = stdout as unknown as Buffer;
            const split = out.indexOf("\r\n\r\n");
            const head = out.subarray(0, split).toString("latin1").split("\r\n");
            let status = 200;
            const headers: Record<string, string> = {};
            for (const line of head) {
              const [name, ...rest] = line.split(":");
              const value = rest.join(":").trim();
              if (/^status$/i.test(name as string)) status = Number.parseInt(value, 10);
              else if (name) headers[name] = value;
            }
            res.writeHead(status, headers);
            res.end(out.subarray(split + 4));
          },
        );
        child.stdin?.end(body);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const { port } = server.address() as AddressInfo;
    return { url: `http://127.0.0.1:${port}/origin.git`, seen };
  }

  it("uses the credential helper for a remote that asks, and leaves the token nowhere", async () => {
    const secret = "github_pat_SECRET0123456789abcdef";
    const w = world("3.14.0");
    const { url, seen } = await httpOrigin(w.origin, secret);
    git(w.work, "remote", "set-url", "origin", url);
    // A git on PATH that records the arguments of every call the script makes.
    const real = execFileSync("bash", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    const argv = join(w.dir, "git-argv.log");
    writeFileSync(
      join(w.bin, "git"),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> '${argv}'\nexec '${real}' "$@"\n`,
    );
    chmodSync(join(w.bin, "git"), 0o755);

    const r = await w.pr("3.15.0", "minor", { GH_TOKEN: secret, GIT_TERMINAL_PROMPT: "0" });
    expect(r.code, r.stderr).toBe(0);

    // The remote asked (401), and git answered with the token from the helper.
    expect(seen.some((s) => s.auth === "")).toBe(true);
    expect(
      seen.filter((s) => s.method === "POST" && s.url.endsWith("git-receive-pack")).length,
    ).toBeGreaterThan(0);
    expect(seen.filter((s) => s.auth !== "").every((s) => s.auth.startsWith("Basic "))).toBe(true);
    expect(git(w.origin, "show", `${BRANCH}:${FILE}`)).toBe("3.15.0");

    // The token is in no output, no argument of git, no remote URL and no git config.
    expect(r.stdout).not.toContain(secret);
    expect(r.stderr).not.toContain(secret);
    expect(r.summary).not.toContain(secret);
    const args = readFileSync(argv, "utf8");
    expect(args).toContain("credential.helper=");
    expect(args).not.toContain(secret);
    expect(r.calls.every((c) => !c.args.join(" ").includes(secret))).toBe(true);
    expect(git(w.work, "remote", "get-url", "origin")).toBe(url);
    expect(readFileSync(join(w.work, ".git", "config"), "utf8")).not.toContain(secret);
    expect(readFileSync(join(w.origin, "config"), "utf8")).not.toContain(secret);
  });
});

describe("the check of the token", () => {
  async function token(env: Record<string, string>, state: Record<string, string> = {}) {
    const w = world();
    for (const [name, value] of Object.entries(state)) w.state(name, value);
    const run = await node(
      TOKEN,
      {
        PATH: `${join(w.dir, "bin")}:${process.env.PATH ?? ""}`,
        FAKE_GH: w.fake,
        GH_REPO: REPO,
        GITHUB_STEP_SUMMARY: join(w.dir, "summary"),
        ...env,
      },
      w.work,
    );
    return { ...run, calls: w.calls() };
  }

  it("passes when the token reads the pull requests and the version file", async () => {
    const r = await token({ GH_TOKEN: "ok" });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain(`The token in KIRO_CLI_VERSION_TOKEN reads ${REPO}.`);
    expect(r.calls.map((c) => c.args.filter((a) => a.startsWith("repos/")))).toEqual([
      [`repos/${REPO}/pulls?state=open&per_page=1`],
      [`repos/${REPO}/contents/packages/bridge/kiro-cli.version`],
    ]);
  });

  it("fails, naming the secret and how to replace it, when there is no token", async () => {
    const r = await token({});
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(
      "The secret KIRO_CLI_VERSION_TOKEN of the environment kiro-cli-version is not set",
    );
    expect(r.stderr).toContain("gh secret set KIRO_CLI_VERSION_TOKEN --env kiro-cli-version");
    expect(r.stderr).toContain('docs/pipeline.md, "Replacing the token"');
    expect(r.calls).toEqual([]);
  });

  it("fails, naming the secret, when GitHub refuses the token", async () => {
    const r = await token({ GH_TOKEN: "refused" });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("GitHub refused the secret KIRO_CLI_VERSION_TOKEN");
    expect(r.stderr).toContain("expired or was revoked");
    expect(r.stderr).toContain("gh secret set KIRO_CLI_VERSION_TOKEN --env kiro-cli-version");
  });

  it("fails when the token cannot read the pull requests", async () => {
    const r = await token({ GH_TOKEN: "noaccess" });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("lacks Contents or Pull requests read access");
    expect(r.stderr).toContain("KIRO_CLI_VERSION_TOKEN");
  });

  it("reads an expiry with an offset such as +0200 as well as UTC", async () => {
    const at = new Date(Date.now() + 30 * 86_400_000 + 3_600_000);
    // The same moment, written two hours ahead of UTC.
    const local = new Date(at.getTime() + 2 * 3_600_000);
    const stamp = `${local.toISOString().slice(0, 19).replace("T", " ")} +0200`;
    const r = await token({ GH_TOKEN: "ok" }, { expiry: stamp });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain(`It expires ${at.toISOString().slice(0, 10)}, in 30 days.`);
    expect(r.stderr).toBe("");
  });

  it("warns when it cannot read the expiry, instead of saying nothing", async () => {
    const r = await token({ GH_TOKEN: "ok" }, { expiry: "next Tuesday" });
    expect(r.code).toBe(0);
    expect(r.stderr).toContain(
      'WARNING: GitHub says the token in KIRO_CLI_VERSION_TOKEN expires "next Tuesday", which is not a date this check can read',
    );
  });

  it("warns when the token expires within 14 days, and says when otherwise", async () => {
    const soon = new Date(Date.now() + 5 * 86_400_000 + 3_600_000);
    const stamp = (d: Date) => `${d.toISOString().slice(0, 19).replace("T", " ")} UTC`;
    const near = await token({ GH_TOKEN: "ok" }, { expiry: stamp(soon) });
    expect(near.code).toBe(0);
    expect(near.stderr).toContain("WARNING: The token in KIRO_CLI_VERSION_TOKEN expires in 5 days");
    const far = await token(
      { GH_TOKEN: "ok" },
      { expiry: stamp(new Date(Date.now() + 60 * 86_400_000 + 3_600_000)) },
    );
    expect(far.code).toBe(0);
    expect(far.stderr).toBe("");
    expect(far.stdout).toContain("in 60 days");
  });
});

// ---------------------------------------------------------------------------------------------
// The rules of the workflow files.
// ---------------------------------------------------------------------------------------------

const workflows = join(root, ".github/workflows");
const files = readdirSync(workflows).filter((f) => /\.ya?ml$/.test(f));
const text = (file: string) => readFileSync(join(workflows, file), "utf8");
const upgrade = text("kiro-cli-version.yml");

/** The text of one top-level job of a workflow file. */
function job(source: string, name: string): string {
  const m = source.match(
    new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  [a-z-]+:\\n|(?![\\s\\S]))`, "m"),
  );
  if (!m) throw new Error(`no job ${name}`);
  return m[1] as string;
}

/** What every `run:` of a workflow holds: the one line after it, or the block under `|`. */
function runBlocks(source: string): string[] {
  const lines = source.split("\n");
  const blocks: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = (lines[i] as string).match(/^(\s*)(?:- )?run:\s*(.*)$/);
    if (!m) continue;
    const indent = (m[1] as string).length;
    const rest = (m[2] as string).trim();
    if (/^[|>][+-]?$/.test(rest)) {
      const block: string[] = [];
      for (let j = i + 1; j < lines.length; j++) {
        const line = lines[j] as string;
        if (line.trim() !== "" && line.length - line.trimStart().length <= indent) break;
        block.push(line);
      }
      blocks.push(block.join("\n"));
    } else {
      blocks.push(rest);
    }
  }
  return blocks;
}

describe("the rules of the workflows", () => {
  it("holds the secret only in the one job that has the environment", () => {
    expect(upgrade).toMatch(/secrets\./);
    const withSecret = ["check", "upgrade"].filter((name) => /secrets\./.test(job(upgrade, name)));
    expect(withSecret).toEqual(["upgrade"]);
    expect(job(upgrade, "upgrade")).toMatch(/^ {4}environment: kiro-cli-version$/m);
    expect(job(upgrade, "check")).not.toMatch(/environment:/);
    // The one secret, and only through the step environment of that job.
    const uses = [...upgrade.matchAll(/secrets\.([A-Za-z_]+)/g)].map((m) => m[1]);
    expect(new Set(uses)).toEqual(new Set(["KIRO_CLI_VERSION_TOKEN"]));
    expect(upgrade.replace(job(upgrade, "upgrade"), "")).not.toMatch(/secrets\./);
    expect(upgrade).not.toMatch(/secrets: inherit|toJSON\(secrets\)/);
  });

  it("keeps every other workflow free of secrets", () => {
    for (const file of files.filter((f) => f !== "kiro-cli-version.yml")) {
      expect(text(file), file).not.toMatch(/\bsecrets\b/);
    }
    expect(text("ci.yml")).not.toMatch(/secrets\./);
  });

  it("pins every action by commit SHA, with its version in a comment", () => {
    for (const file of files) {
      const uses = [...text(file).matchAll(/^\s*(?:- )?uses:\s*(.+)$/gm)].map((m) =>
        (m[1] as string).trim(),
      );
      expect(uses.length, file).toBeGreaterThan(0);
      for (const use of uses) {
        expect(use, `${file}: ${use}`).toMatch(/^[\w.-]+\/[\w./-]+@[0-9a-f]{40} # v\d+(\.\d+)*$/);
      }
    }
  });

  it("uses the pins of ci.yml, and the actions that ci.yml uses", () => {
    const pins = (source: string) =>
      new Map([...source.matchAll(/uses:\s*([\w./-]+)@([0-9a-f]{40})/g)].map((m) => [m[1], m[2]]));
    const ci = pins(text("ci.yml"));
    for (const [action, sha] of pins(upgrade)) {
      expect(ci.get(action), action).toBe(sha);
    }
  });

  it("has no GitHub expression inside a run block of the new workflow", () => {
    const blocks = runBlocks(upgrade);
    expect(blocks.length).toBeGreaterThanOrEqual(3);
    for (const block of blocks) expect(block).not.toContain("${{");
    // What the runs need comes from `env:`, as values.
    expect(upgrade).toMatch(/KIRO_CLI_NEW: \$\{\{ needs\.check\.outputs\.latest \}\}/);
  });

  it("runs once a day, not on the hour, and by hand, with a read-only token", () => {
    expect(upgrade).toMatch(
      /^on:\n {2}schedule:\n(?: {4}#[^\n]*\n)* {4}- cron: "\d+ \d+ \* \* \*"$/m,
    );
    const minute = Number(upgrade.match(/cron: "(\d+) /)?.[1]);
    expect(minute).toBeGreaterThan(0);
    expect(minute).toBeLessThan(60);
    expect(upgrade).toMatch(/^ {2}workflow_dispatch:$/m);
    expect(upgrade).toMatch(/^permissions:\n {2}contents: read$/m);
    expect(upgrade).not.toMatch(/pull-requests: write|contents: write/);
  });

  it("never runs two runs at the same time, and does not cancel one that has started", () => {
    expect(upgrade).toMatch(
      /^concurrency:\n {2}group: kiro-cli-version\n {2}cancel-in-progress: false$/m,
    );
  });

  it("checks without the secret, then opens the pull request in the environment, after the token check", () => {
    expect(job(upgrade, "upgrade")).toMatch(/needs: check/);
    const steps = job(upgrade, "upgrade");
    expect(steps.indexOf("kiro-cli-token-check.mjs")).toBeGreaterThan(-1);
    expect(steps.indexOf("kiro-cli-token-check.mjs")).toBeLessThan(
      steps.indexOf("kiro-cli-pr.mjs"),
    );
    // The token check runs on every run, the pull request step only for a newer version.
    const tokenStep = steps.slice(
      steps.indexOf("Check that the token works"),
      steps.indexOf("Open, move"),
    );
    expect(tokenStep).not.toMatch(/\bif:/);
    expect(steps.slice(steps.indexOf("Open, move"))).toMatch(/if: .*minor.*patch.*major/);
    expect(job(upgrade, "check")).toContain("scripts/kiro-cli-latest.mjs");
  });

  it("checks out the whole history in the job that opens the pull request", () => {
    const upgradeJob = job(upgrade, "upgrade");
    const checkout = upgradeJob.slice(upgradeJob.indexOf("actions/checkout@"));
    expect(checkout.slice(0, checkout.indexOf("- name:"))).toMatch(/^ {10}fetch-depth: 0$/m);
  });

  it("gives the pull request step the environment the script reads, and no other", () => {
    const steps = job(upgrade, "upgrade");
    const step = steps.slice(steps.indexOf("- name: Open, move or leave the pull request"));
    const envBlock = step.slice(step.indexOf("env:\n") + 5, step.indexOf("run:"));
    const names = [...envBlock.matchAll(/^ {10}([A-Z_]+):/gm)].map((m) => m[1]);
    expect(names).toEqual(["GH_TOKEN", "GH_REPO", "KIRO_CLI_NEW", "KIRO_CLI_OUTCOME", "RUN_URL"]);
    const script = readFileSync(PR, "utf8");
    for (const name of names) expect(script, name).toMatch(new RegExp(`env\\.${name}\\b`));
  });

  it("does not leave the token in the checkout", () => {
    const steps = upgrade
      .split(/^ {6}- /m)
      .filter((step) => step.startsWith("uses: actions/checkout@"));
    expect(steps).toHaveLength(2);
    for (const step of steps) expect(step).toContain("persist-credentials: false");
  });
});
