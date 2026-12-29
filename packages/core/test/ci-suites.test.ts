/**
 * Whether the suites run (.github/workflows/ci.yml, jobs `tests`, `browser tests (n/4)` and
 * `emulator suites`): a pull request that changes only documents and records skips them, and
 * `ci` still judges (scripts/suites-needed.sh, scripts/ci-verdict.sh).
 */

import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const workflow = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");

function job(name: string): string {
  const m = workflow.match(
    new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  [a-z-]+:\\n|(?![\\s\\S]))`, "m"),
  );
  if (!m) throw new Error(`ci.yml has no job ${name}`);
  return m[1] as string;
}

/** What the script says for these changed files, as `git diff --name-only` lists them. */
function needed(...files: string[]): boolean {
  const r = spawnSync("bash", [join(root, "scripts/suites-needed.sh")], {
    encoding: "utf8",
    input: files.length ? `${files.join("\n")}\n` : "",
  });
  expect(r.status).toBe(0);
  expect(["true", "false"]).toContain(r.stdout.trim());
  return r.stdout.trim() === "true";
}

describe("which changes need the suites", () => {
  it("does not need them for one issue, or for its events", () => {
    expect(
      needed(
        "docs/issues/items/kc6858n5-run-the-cards-browser-tests-in-the-mcp-inspector-instead-of.md",
      ),
    ).toBe(false);
    expect(needed("docs/issues/events/kc6858n5/20260101T000000Z-comment.yaml")).toBe(false);
  });

  it("does not need them for a decision, a design, a plan or an operator page", () => {
    expect(needed("docs/adr/decisions/0hk9xzah-reserve-an-idempotency-key.md")).toBe(false);
    expect(needed("docs/adr/events/0hk9xzah/20260101T000000Z-accept.yaml")).toBe(false);
    expect(needed("docs/design/session-views.md")).toBe(false);
    expect(needed("docs/plan/session-views.md")).toBe(false);
    expect(needed("docs/testing.md", "docs/README.md", "AGENTS.md", "README.md")).toBe(false);
  });

  it("does not need them for many documents and records together", () => {
    expect(
      needed(
        "docs/design/kiro-accounts.md",
        "docs/issues/items/a.md",
        "docs/issues/events/a/b.yaml",
        "docs/adr/decisions/c.md",
        "SECURITY.md",
      ),
    ).toBe(false);
  });

  it("needs them when a document and a source file change together", () => {
    expect(needed("docs/design/session-views.md", "packages/core/src/index.ts")).toBe(true);
    expect(needed("packages/core/src/index.ts", "docs/design/session-views.md")).toBe(true);
  });

  it("needs them for a document that a test reads", () => {
    expect(needed("tasks/README.md")).toBe(true);
    expect(needed("docs/design/session-views.md", "tasks/README.md")).toBe(true);
    expect(needed("packages/mcp/skills/kiro-remote-sessions/SKILL.md")).toBe(true);
    expect(needed("packages/mcp/skills/kiro-remote-sessions/references/turn-loop.md")).toBe(true);
    expect(needed(".github/workflows/ci.yml")).toBe(true);
  });

  it("needs them for a kind of file nobody listed", () => {
    for (const file of [
      "docs/diagram.png",
      "docs/delivery/build-board.mjs",
      "docs/delivery/index.html",
      "docs/design/session-views.pdf",
      "docs/design/sub/deeper.md",
      "docs/notes.txt",
      "docs/adr/tool.ts",
      "docs/issues/items/script.sh",
      "NOTES.md",
      "CHANGELOG.md",
      "packages/core/README.md",
      ".kiro/skills/adr/SKILL.md",
      "deploy.toml",
      "package.json",
      "scripts/suites-needed.sh",
      "something-new/anything",
    ]) {
      expect(needed("docs/README.md", file), file).toBe(true);
    }
  });

  it("needs them when nothing is listed as changed", () => {
    expect(needed()).toBe(true);
  });

  it("does not take a name that only starts like a folder of documents", () => {
    expect(needed("docs-old/a.md")).toBe(true);
    expect(needed("docs/adrs/a.md")).toBe(true);
    expect(needed("docs/issues-old/a.yaml")).toBe(true);
  });

  it("ignores blank lines, but a blank list is not a document", () => {
    const r = spawnSync("bash", [join(root, "scripts/suites-needed.sh")], {
      encoding: "utf8",
      input: "\n\ndocs/testing.md\n\n",
    });
    expect(r.stdout.trim()).toBe("false");
    expect(
      spawnSync("bash", [join(root, "scripts/suites-needed.sh")], {
        encoding: "utf8",
        input: "\n",
      }).stdout.trim(),
    ).toBe("true");
  });

  it("sees a file renamed out of packages/, when the names are listed as the workflow lists them", () => {
    const repo = mkdtempSync(join(tmpdir(), "suites-needed-"));
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], {
        cwd: repo,
        encoding: "utf8",
      });
    try {
      git("init", "-q", "-b", "main");
      mkdirSync(join(repo, "packages/core/src"), { recursive: true });
      mkdirSync(join(repo, "docs"));
      writeFileSync(join(repo, "packages/core/src/notes.md"), "a note\n".repeat(40));
      git("add", "-A");
      git("commit", "-q", "-m", "base");
      git("mv", "packages/core/src/notes.md", "docs/notes.md");
      git("commit", "-q", "-m", "move it into docs");
      const run = (flag: string[]) =>
        spawnSync(
          "bash",
          [
            "-c",
            `git diff --name-only ${flag.join(" ")} HEAD^1 HEAD | ${join(root, "scripts/suites-needed.sh")}`,
          ],
          { cwd: repo, encoding: "utf8" },
        ).stdout.trim();
      // The wrong way: only the new name, which is a document.
      expect(run([])).toBe("false");
      // What the workflow runs: the old name is listed too, and it is not a document.
      expect(run(["--no-renames"])).toBe("true");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("is not told by a test that reads a listed file: none does", () => {
    // The survey of docs/testing.md#documents-and-records, kept honest: a source that reads files
    // and names a document or a folder of documents by path would make a skipped job depend on it.
    // The top-level README.md, SECURITY.md and LICENSE are not matched by name: temporary
    // repositories of tests hold files of those names, and tasks/README.md is read by tasks.test.ts.
    const named = /["'`](docs|docs\/[a-z/]*|AGENTS\.md)["'`/]/;
    const reads = /readFileSync|readFile\(|readdirSync|readdir\(|existsSync|statSync/;
    const me = new Set([
      "packages/core/test/ci-suites.test.ts",
      // Lists names in a throwaway repository, and does not read the repository's own.
      "packages/core/test/ci-engine.test.ts",
    ]);
    const found: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        if (["node_modules", "dist", "cdk.out", "basic-host", ".git"].includes(name)) continue;
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.(ts|tsx|mjs|js)$/.test(name)) {
          const rel = relative(root, path);
          if (me.has(rel)) continue;
          const text = readFileSync(path, "utf8");
          if (!reads.test(text)) continue;
          // A path is built on the line that names the folder or the file.
          const builds = /join\(|resolve\(|new URL\(|readFile|readdir|existsSync|statSync/;
          if (text.split("\n").some((line) => builds.test(line) && named.test(line))) {
            found.push(rel);
          }
        }
      }
    };
    for (const dir of ["packages", "e2e", "scripts", "tasks"]) walk(join(root, dir));
    expect(found).toEqual([]);
  });
});

const GREEN = {
  VERIFY: "success",
  TEST: "success",
  BROWSER: "success",
  EMULATOR: "success",
  CHANGES: "success",
  ENGINE: "skipped",
  IMAGE_CHANGED: "false",
  SUITES_NEEDED: "true",
};

function verdict(env: Record<string, string>) {
  const r = spawnSync("bash", [join(root, "scripts/ci-verdict.sh")], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", ...GREEN, ...env },
  });
  return { green: r.status === 0, stdout: r.stdout, stderr: r.stderr };
}

const SUITE_JOBS = ["TEST", "BROWSER", "EMULATOR"] as const;
const SKIPPED = { TEST: "skipped", BROWSER: "skipped", EMULATOR: "skipped" };

describe("the verdict of job ci, for the suites", () => {
  it("is green when the suites were needed and passed", () => {
    expect(verdict({}).green).toBe(true);
  });

  it("is green when the suites were skipped because they were not needed", () => {
    const r = verdict({ ...SKIPPED, SUITES_NEEDED: "false" });
    expect(r.green).toBe(true);
    expect(r.stdout).toContain("suites (not needed)");
  });

  it("is green when the suites ran though they were not needed", () => {
    expect(verdict({ SUITES_NEEDED: "false" }).green).toBe(true);
  });

  it.each(SUITE_JOBS)("is red when %s was needed and did not run", (name) => {
    const r = verdict({ [name]: "skipped", SUITES_NEEDED: "true" });
    expect(r.green).toBe(false);
    expect(r.stderr).toMatch(/^ci is red: .* are needed, because something other than documents/);
  });

  it.each(SUITE_JOBS)("is red when %s failed or was cancelled, needed or not", (name) => {
    for (const result of ["failure", "cancelled", "timed_out", ""]) {
      for (const needs of ["true", "false"]) {
        const r = verdict({ ...SKIPPED, [name]: result, SUITES_NEEDED: needs });
        expect(r.green, `${name}=${result} needed=${needs}`).toBe(false);
      }
    }
  });

  it("is red when nobody said whether the suites were needed", () => {
    for (const answer of ["", "maybe", "TRUE"]) {
      for (const results of [SKIPPED, {}]) {
        const r = verdict({ ...results, SUITES_NEEDED: answer });
        expect(r.green, `'${answer}'`).toBe(false);
        expect(r.stderr).toContain("gave no answer (SUITES_NEEDED=");
      }
    }
  });

  it("is red when the check of what changed did not succeed, even with every suite skipped", () => {
    for (const result of ["failure", "cancelled", "skipped", ""]) {
      expect(verdict({ ...SKIPPED, SUITES_NEEDED: "false", CHANGES: result }).green, result).toBe(
        false,
      );
    }
  });

  it("is red when lint, build and verify did not succeed, even when the suites were not needed", () => {
    for (const result of ["failure", "cancelled", "skipped", ""]) {
      expect(verdict({ ...SKIPPED, SUITES_NEEDED: "false", VERIFY: result }).green, result).toBe(
        false,
      );
    }
  });

  it("judges the engine check as before, in a pull request of documents", () => {
    expect(verdict({ ...SKIPPED, SUITES_NEEDED: "false", ENGINE: "skipped" }).green).toBe(true);
    expect(verdict({ ...SKIPPED, SUITES_NEEDED: "false", ENGINE: "failure" }).green).toBe(false);
  });
});

describe("the workflow, for the suites", () => {
  it.each(["test", "browser", "emulator"])(
    "runs job %s only when the suites are needed",
    (name) => {
      const j = job(name);
      expect(j).toMatch(/needs: changes/);
      expect(j).toContain("if: ${{ needs.changes.outputs.suites == 'true' }}");
    },
  );

  it("always runs lint, build and verify, and does not wait for the check of what changed", () => {
    const verify = job("verify");
    expect(verify).not.toMatch(/^ {4}(needs|if):/m);
  });

  it("decides it in job changes, with the script, and runs everything on a push", () => {
    const changes = job("changes");
    expect(changes).toContain("scripts/suites-needed.sh");
    expect(changes).toContain("suites: ${{ steps.image.outputs.suites }}");
    expect(changes).toContain('echo "suites=$suites" >>"$GITHUB_OUTPUT"');
    expect(changes).toMatch(/else\n\s+image=true\n\s+suites=true\n\s+fi/);
  });

  it("does not skip the whole workflow by path: the ruleset requires ci", () => {
    expect(workflow).not.toMatch(/paths-ignore|^\s+paths:/m);
  });
});
