/**
 * The kiro-cli version is the one line of packages/bridge/kiro-cli.version, not a deploy setting.
 * The move from the old to the new must not break a deploy, and these tests are what was found by
 * reading the pipeline's code (@nikovirtala/deployment):
 *
 * - The settings are read from SSM by the schema of deploy.toml, so a parameter the schema does not
 *   name is never read, and one it names is passed to the CDK app as `-c <context>=<value>`.
 * - A failed deploy or smoke check deploys the last good commit from a `git worktree` of it with
 *   the settings the run resolved from THIS commit's deploy.toml (`CdkTarget.rollback`). Until the
 *   commit that moved the version into the repository is the last good one, the last good commit is
 *   an older one whose app requires `-c kiroCliVersion`. So deploy.toml still names the setting,
 *   without requiring it, and nothing deletes the parameter.
 * - `pipeline.sh settings` removes every parameter that deploy.env no longer sets.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import {
  type Aws,
  contextArgs,
  type Exec,
  loadConfig,
  parseEnvFile,
  publishSettings,
  resolveSettings,
} from "@nikovirtala/deployment";
import { CdkTarget } from "@nikovirtala/deployment/cdk";
import { afterAll, describe, expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "..", "..", "..");
const config = loadConfig(path.join(ROOT, "deploy.toml"));
const deployToml = readFileSync(path.join(ROOT, "deploy.toml"), "utf8");
const versionFile = readFileSync(
  path.join(ROOT, "packages/bridge/kiro-cli.version"),
  "utf8",
).trim();

/** The settings of the stored deployment, as SSM holds them today, except the version. */
const STORED = {
  HOSTED_ZONE_ID: "Z0123456789ABCDEFGHIJ",
  GITHUB_APP_SECRET_ARN:
    "arn:aws:secretsmanager:eu-north-1:827333031966:secret:kiro-remote/github-app-AbC123",
};
const spec = config.specs.find((s) => s.key === "KIRO_CLI_VERSION");

describe("the setting KIRO_CLI_VERSION in deploy.toml", () => {
  it("is still named, for a rollback to a commit that needs it, and is never required, defaulted or checked", () => {
    expect(spec).toBeDefined();
    expect(spec?.context).toBe("kiroCliVersion");
    expect(spec?.required).toBeUndefined();
    expect(spec?.default).toBeUndefined();
    expect(spec?.pattern).toBeUndefined();
    expect(spec?.fallback).toBeUndefined();
  });

  it("says why it is there and when it can go", () => {
    expect(deployToml).toMatch(/KIRO_CLI_VERSION is NOT a setting of the current commit/);
    expect(deployToml).toMatch(/last good one/);
    expect(deployToml).toMatch(/Remove this entry, with the parameter and the line in deploy\.env/);
  });
});

describe("a first deploy of this commit, with the old setting around", () => {
  it.each([
    ["SSM still holds 3.1.0", { ...STORED, KIRO_CLI_VERSION: "3.1.0" }],
    ["SSM holds no parameter for it", { ...STORED }],
    ["SSM holds a blank", { ...STORED, KIRO_CLI_VERSION: "  " }],
    ["SSM holds something that is not a version", { ...STORED, KIRO_CLI_VERSION: "latest" }],
    ["SSM holds a value with a v prefix and two parts", { ...STORED, KIRO_CLI_VERSION: "v3.1" }],
  ])("is not refused when %s", (_label, ssm) => {
    expect(resolveSettings(config.specs, ssm).errors).toEqual([]);
  });

  it("is not refused when deploy.env still has the line", () => {
    const env = {
      ...parseEnvFile(
        "KIRO_CLI_VERSION=3.8.0\nPUBLIC_BASE_URL=https://kiro-remote.nikovirtala.dev\n",
      ),
      ...STORED,
    };
    expect(resolveSettings(config.specs, env).errors).toEqual([]);
  });

  it("passes the stored value on as the CDK context, which the app ignores", () => {
    const { values } = resolveSettings(config.specs, { ...STORED, KIRO_CLI_VERSION: "3.1.0" });
    expect(values.KIRO_CLI_VERSION).toBe("3.1.0");
    expect(contextArgs(config.specs, values)).toContain("kiroCliVersion=3.1.0");
    expect(
      contextArgs(config.specs, resolveSettings(config.specs, STORED).values).join(" "),
    ).not.toContain("kiroCliVersion");
  });

  describe("the app, given what the pipeline passes", () => {
    const out: string[] = [];
    afterAll(() => {
      for (const d of out) rmSync(d, { recursive: true, force: true });
    });

    /** Runs bin/app.ts with the context the pipeline's `cdk synth` would pass for these settings. */
    function synth(ssm: Record<string, string>) {
      const outdir = mkdtempSync(path.join(tmpdir(), "pipeline-synth-"));
      out.push(outdir);
      const { values } = resolveSettings(config.specs, ssm);
      const args = contextArgs(config.specs, values);
      const context: Record<string, string> = {};
      for (let i = 0; i < args.length; i += 2) {
        const [k, ...v] = (args[i + 1] as string).split("=");
        context[k as string] = v.join("=");
      }
      const r = spawnSync(process.execPath, [path.join(ROOT, "packages/cdk/bin/app.ts")], {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH ?? "",
          CDK_OUTDIR: outdir,
          CDK_CONTEXT_JSON: JSON.stringify(context),
        },
      });
      const assetsFile = path.join(outdir, "KiroRemoteStack.assets.json");
      const assets = existsSync(assetsFile)
        ? (JSON.parse(readFileSync(assetsFile, "utf8")) as {
            dockerImages?: Record<string, { source: { dockerBuildArgs?: Record<string, string> } }>;
          })
        : {};
      return {
        ...r,
        context,
        buildArgs: Object.values(assets.dockerImages ?? {}).map((i) => i.source.dockerBuildArgs),
      };
    }

    it("builds the image from the file when SSM still holds 3.1.0", () => {
      const r = synth({
        ...parseEnvFile(readFileSync(path.join(ROOT, "deploy.env.example"), "utf8")),
        ...STORED,
        KIRO_CLI_VERSION: "3.1.0",
      });
      expect(r.context.kiroCliVersion).toBe("3.1.0");
      expect(r.status).toBe(0);
      expect(r.buildArgs.length).toBeGreaterThan(0);
      expect(r.buildArgs.every((a) => a?.KIRO_CLI_VERSION === versionFile)).toBe(true);
      expect(versionFile).not.toBe("3.1.0");
    }, 60_000);

    it("builds the image from the file when SSM holds no parameter at all", () => {
      const r = synth({ ...STORED });
      expect(r.context.kiroCliVersion).toBeUndefined();
      expect(r.status).toBe(0);
      expect(r.buildArgs.every((a) => a?.KIRO_CLI_VERSION === versionFile)).toBe(true);
    }, 60_000);
  });
});

describe("a rollback to the last good commit, which is older than this one", () => {
  /** What a CdkTarget does, recorded: git and pnpm calls, and the cdk calls with their directory. */
  function rollback(ssm: Record<string, string>) {
    const calls: Array<{ cmd: string; args: readonly string[]; cwd?: string }> = [];
    const exec: Exec = (cmd, args, opts) => {
      calls.push({ cmd, args, ...(opts?.cwd ? { cwd: opts.cwd } : {}) });
      return { status: 0, stdout: "", stderr: "" };
    };
    const r = config.raw;
    const target = new CdkTarget({
      app: {
        cdk: r.target.cdk,
        dir: r.target.dir,
        output: r.target.output,
        stacks: r.target.stacks,
      },
      exec,
      aws: { region: "eu-north-1" } as unknown as Aws,
      repoRoot: "/work/repo",
      specs: config.specs,
      provenance: {
        commit: "newsha",
        repositoryUrl: "https://github.com/nikovirtala/kiro-remote",
        environment: "production",
      },
      deployEnv: () => ({}),
      account: () => "827333031966",
      log: () => {},
      rollbackTriggers: r.target.rollback_triggers,
    });
    const { values } = resolveSettings(config.specs, ssm);
    return { calls, done: target.rollback("0123456789abcdef", values) };
  }

  it("deploys it from a worktree with the stored version setting, which its app needs", async () => {
    const { calls, done } = rollback({ ...STORED, KIRO_CLI_VERSION: "3.1.0" });
    expect((await done).ok).toBe(true);
    const cdk = calls.find((c) => c.cmd === "pnpm" && c.args.includes("deploy"));
    expect(cdk?.cwd).toMatch(/rollback-0123456789ab[\\/]packages[\\/]cdk$/);
    const context = (cdk?.args ?? []).filter((_, i, a) => a[i - 1] === "-c");
    expect(context).toContain("kiroCliVersion=3.1.0");
    // The same settings as a deploy of this commit passes, and the provenance of the commit it deploys.
    expect(context).toContain(`hostedZoneId=${STORED.HOSTED_ZONE_ID}`);
    expect(context.some((c) => c.endsWith("=0123456789abcdef"))).toBe(true);
    expect(calls.some((c) => c.cmd === "git" && c.args.includes("worktree"))).toBe(true);
  });

  it("passes no version when the parameter is gone, which an older app refuses: the parameter stays until this commit is the last good one", async () => {
    const { calls, done } = rollback({ ...STORED });
    expect((await done).ok).toBe(true);
    const cdk = calls.find((c) => c.cmd === "pnpm" && c.args.includes("deploy"));
    expect(cdk?.args).not.toContain("kiroCliVersion=3.1.0");
  });
});

describe("pipeline.sh settings, which copies deploy.env into SSM", () => {
  /** An SSM stand-in that records the writes of publishSettings. */
  function ssm(initial: Record<string, string>) {
    const store = new Map(Object.entries(initial));
    const sent: string[] = [];
    return {
      store,
      sent,
      client: {
        send: async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
          const name = cmd.constructor.name;
          sent.push(name);
          if (name === "GetParametersByPathCommand") {
            const prefix = String(cmd.input.Path);
            return {
              Parameters: [...store].map(([k, v]) => ({ Name: `${prefix}${k}`, Value: v })),
            };
          }
          if (name === "PutParameterCommand") {
            const key = String(cmd.input.Name).split("/").pop() as string;
            store.set(key, String(cmd.input.Value));
          }
          if (name === "DeleteParametersCommand") {
            for (const n of cmd.input.Names as string[]) store.delete(n.split("/").pop() as string);
          }
          return {};
        },
      },
    };
  }
  const prefix = config.raw.settings.prefix;

  it("keeps the parameter while deploy.env still has the line", async () => {
    const s = ssm({ KIRO_CLI_VERSION: "3.1.0" });
    const env = { ...parseEnvFile("KIRO_CLI_VERSION=3.1.0"), ...STORED };
    await publishSettings(s.client as never, prefix, config.specs, env);
    expect(s.store.get("KIRO_CLI_VERSION")).toBe("3.1.0");
  });

  it("removes it when deploy.env no longer has the line: do that only after this commit is the last good one", async () => {
    const s = ssm({ KIRO_CLI_VERSION: "3.1.0" });
    await publishSettings(s.client as never, prefix, config.specs, { ...STORED });
    expect(s.store.has("KIRO_CLI_VERSION")).toBe(false);
  });
});
