/**
 * The engine check of CI (.github/workflows/ci.yml, job `engine`): when it is needed, and what the
 * required check `ci` says about it. `ci` is green when the engine check passed or wasn't needed,
 * and red when it failed or was needed and didn't run (scripts/ci-verdict.sh).
 */

import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const workflow = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
const dockerfile = readFileSync(join(root, "packages/bridge/Dockerfile.lambda"), "utf8");

/** The text of one job of the workflow: from its key to the next job's. */
function job(name: string): string {
  const m = workflow.match(
    new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  [a-z-]+:\\n|(?![\\s\\S]))`, "m"),
  );
  if (!m) throw new Error(`ci.yml has no job ${name}`);
  return m[1] as string;
}

const GREEN = {
  VERIFY: "success",
  TEST: "success",
  BROWSER: "success",
  EMULATOR: "success",
  CHANGES: "success",
  SUITES_NEEDED: "true",
};

function verdict(env: Record<string, string>) {
  const r = spawnSync("bash", [join(root, "scripts/ci-verdict.sh")], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", ...env },
  });
  return { green: r.status === 0, stdout: r.stdout, stderr: r.stderr };
}

describe("the verdict of job ci", () => {
  it.each([
    ["the engine check passed, and was needed", { ENGINE: "success", IMAGE_CHANGED: "true" }, true],
    [
      "the engine check was skipped, and was not needed",
      { ENGINE: "skipped", IMAGE_CHANGED: "false" },
      true,
    ],
    [
      "the engine check passed, though it was not needed",
      { ENGINE: "success", IMAGE_CHANGED: "false" },
      true,
    ],
    ["the engine check failed", { ENGINE: "failure", IMAGE_CHANGED: "true" }, false],
    ["the engine check was cancelled", { ENGINE: "cancelled", IMAGE_CHANGED: "true" }, false],
    [
      "the engine check was needed and did not run",
      { ENGINE: "skipped", IMAGE_CHANGED: "true" },
      false,
    ],
    [
      "the engine check failed though it was not needed",
      { ENGINE: "failure", IMAGE_CHANGED: "false" },
      false,
    ],
    ["nobody said whether it was needed", { ENGINE: "skipped", IMAGE_CHANGED: "" }, false],
    [
      "nobody said whether it was needed, and it passed",
      { ENGINE: "success", IMAGE_CHANGED: "" },
      false,
    ],
  ])("when %s, it is %s", (_label, env, green) => {
    const r = verdict({ ...GREEN, ...env });
    expect(r.green).toBe(green);
    if (!green) expect(r.stderr).toMatch(/^ci is red: /);
  });

  it("says what failed, in the red case", () => {
    expect(verdict({ ...GREEN, ENGINE: "failure", IMAGE_CHANGED: "true" }).stderr).toContain(
      "the engine check is needed, because something that goes into the bridge image changed, and it did not succeed (failure)",
    );
  });

  it.each(["VERIFY", "TEST", "BROWSER", "EMULATOR", "CHANGES"])(
    "is red when %s did not succeed, whatever the engine check says",
    (name) => {
      for (const result of ["failure", "cancelled", "skipped", ""]) {
        const r = verdict({ ...GREEN, [name]: result, ENGINE: "skipped", IMAGE_CHANGED: "false" });
        expect(r.green, `${name}=${result}`).toBe(false);
      }
    },
  );

  it("is green when nothing needed the engine check and the other jobs passed", () => {
    expect(verdict({ ...GREEN, ENGINE: "skipped", IMAGE_CHANGED: "false" }).green).toBe(true);
  });
});

describe("the workflow", () => {
  it("makes ci need the check of what changed and the engine check, and pass their results on", () => {
    const ci = job("ci");
    expect(ci).toMatch(/needs: \[verify, test, browser, emulator, changes, engine\]/);
    expect(ci).toMatch(/if: \$\{\{ always\(\) \}\}/);
    const script = readFileSync(join(root, "scripts/ci-verdict.sh"), "utf8");
    for (const [variable, expression] of [
      ["VERIFY", "needs.verify.result"],
      ["TEST", "needs.test.result"],
      ["BROWSER", "needs.browser.result"],
      ["EMULATOR", "needs.emulator.result"],
      ["CHANGES", "needs.changes.result"],
      ["ENGINE", "needs.engine.result"],
      ["IMAGE_CHANGED", "needs.changes.outputs.image"],
    ] as const) {
      expect(ci, variable).toContain(`${variable}: \${{ ${expression} }}`);
      expect(script, variable).toContain(`\${${variable}:-}`);
    }
    expect(ci).toContain("SUITES_NEEDED: ${{ needs.changes.outputs.suites }}");
    expect(readFileSync(join(root, "scripts/ci-verdict.sh"), "utf8")).toContain(
      "${SUITES_NEEDED:-}",
    );
    expect(ci).toContain("scripts/ci-verdict.sh");
  });

  it("runs the engine check on a GitHub-hosted arm runner, only when the image changed", () => {
    const engine = job("engine");
    expect(engine).toMatch(/needs: changes/);
    expect(engine).toMatch(/if: \$\{\{ needs\.changes\.outputs\.image == 'true' \}\}/);
    expect(engine).toMatch(/runs-on: ubuntu-24\.04-arm/);
    expect(engine).toContain("scripts/engine-smoke.sh");
  });

  it("decides what changed on a pull request from the merge commit, and runs everything on a push", () => {
    const changes = job("changes");
    expect(changes).toContain("fetch-depth: 2");
    expect(changes).toContain("git diff --name-only --no-renames HEAD^1 HEAD");
    expect(changes).toContain("scripts/image-changed.sh");
    expect(changes).toMatch(/else\n\s+image=true\n\s+suites=true/);
    // A failing git diff must fail the job, not read as "nothing changed".
    expect(changes).toContain("set -euo pipefail");
  });

  it("holds no secret", () => {
    expect(workflow).not.toMatch(/secrets\./);
    expect(workflow).toMatch(/permissions:\n {2}contents: read/);
  });
});

describe("what goes into the image", () => {
  function changed(...files: string[]): boolean {
    const r = spawnSync("bash", [join(root, "scripts/image-changed.sh")], {
      encoding: "utf8",
      input: `${files.join("\n")}\n`,
    });
    expect(r.status).toBe(0);
    return r.stdout.trim() === "true";
  }

  it("is changed by the version file, the Dockerfile, the bridge and core sources, and the lockfile", () => {
    for (const file of [
      "packages/bridge/kiro-cli.version",
      "packages/bridge/Dockerfile.lambda",
      "packages/bridge/src/kas-engine.ts",
      "packages/core/src/index.ts",
      "pnpm-lock.yaml",
      "package.json",
      "tsconfig.base.json",
      "scripts/engine-smoke.sh",
      ".github/workflows/ci.yml",
      ".dockerignore",
    ]) {
      expect(changed("docs/README.md", file), file).toBe(true);
    }
  });

  it("is not changed by the rest of the repository, or by tests", () => {
    expect(
      changed(
        "docs/deploy.md",
        "README.md",
        "packages/mcp/src/session-card.ts",
        "packages/api/src/index.ts",
        "packages/cdk/src/construct.ts",
        "packages/bridge/test/kas-engine.test.ts",
        "packages/bridge/src/engine-smoke.test.ts",
        "packages/core/test/ci-engine.test.ts",
        "deploy.toml",
      ),
    ).toBe(false);
    expect(changed()).toBe(false);
  });

  it("sees a file renamed out of an input path, when the names are listed as the workflow lists them", () => {
    const repo = mkdtempSync(join(tmpdir(), "image-changed-"));
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], {
        cwd: repo,
        encoding: "utf8",
      });
    try {
      git("init", "-q", "-b", "main");
      mkdirSync(join(repo, "packages/bridge/src"), { recursive: true });
      mkdirSync(join(repo, "docs"));
      const body = `${"export const engine = 1;\n".repeat(40)}`;
      writeFileSync(join(repo, "packages/bridge/src/engine.ts"), body);
      git("add", "-A");
      git("commit", "-q", "-m", "base");
      git("mv", "packages/bridge/src/engine.ts", "docs/engine.md");
      git("commit", "-q", "-m", "move it out of the image");
      const run = (flag: string[]) =>
        spawnSync(
          "bash",
          [
            "-c",
            `git diff --name-only ${flag.join(" ")} HEAD^1 HEAD | ${join(root, "scripts/image-changed.sh")}`,
          ],
          {
            cwd: repo,
            encoding: "utf8",
          },
        ).stdout.trim();
      // The wrong way: git prints only the new name, and the image is thought unchanged.
      expect(git("diff", "--name-only", "HEAD^1", "HEAD").trim()).toBe("docs/engine.md");
      expect(run([])).toBe("false");
      // What the workflow runs: both names, so the removal from the image is seen.
      expect(run(["--no-renames"])).toBe("true");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("covers every path the Dockerfile copies from the build context", () => {
    const sources = [...dockerfile.matchAll(/^COPY\s+(?!--from)(.+?)\s+\S+$/gm)].flatMap((m) =>
      (m[1] as string).split(/\s+/),
    );
    expect(sources).toContain("packages/bridge/kiro-cli.version");
    expect(sources.length).toBeGreaterThan(5);
    for (const source of sources) {
      // A directory is changed by a file under it.
      const file = /\.[a-z]+$|\.version$/.test(source) ? source : `${source}/src/index.ts`;
      expect(changed(file), source).toBe(true);
    }
  });
});
