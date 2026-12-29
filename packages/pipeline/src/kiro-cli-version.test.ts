/**
 * The kiro-cli version is the one line of packages/bridge/kiro-cli.version, and no deploy setting
 * moves it. These tests hold that for the pipeline's side (@nikovirtala/deployment):
 *
 * - deploy.toml names no setting for it, so the pipeline passes no `-c kiroCliVersion`, whatever SSM
 *   holds under the settings prefix: a parameter the schema does not name is never read.
 * - A parameter that is still in SSM (before `pipeline.sh settings` removes it) refuses nothing and
 *   changes neither the context of a deploy nor that of a rollback.
 * - The app builds the bridge image from the file, given what the pipeline passes.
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
const versionFile = readFileSync(
  path.join(ROOT, "packages/bridge/kiro-cli.version"),
  "utf8",
).trim();

/** The settings of the stored deployment, as SSM holds them. */
const STORED = {
  HOSTED_ZONE_ID: "Z0123456789ABCDEFGHIJ",
  GITHUB_APP_SECRET_ARN:
    "arn:aws:secretsmanager:eu-north-1:827333031966:secret:kiro-remote/github-app-AbC123",
};
/** A parameter of the old setting, which may still be in SSM until `pipeline.sh settings` removes it. */
const LEFTOVER = { ...STORED, KIRO_CLI_VERSION: "3.1.0" };

describe("the deploy settings", () => {
  it("name nothing that carries the kiro-cli version", () => {
    expect(config.specs.map((s) => s.key)).not.toContain("KIRO_CLI_VERSION");
    expect(config.specs.map((s) => s.context)).not.toContain("kiroCliVersion");
  });

  it("are not written by deploy.sh or the example deploy.env as a setting", () => {
    const script = readFileSync(path.join(ROOT, "scripts", "deploy.sh"), "utf8");
    const example = parseEnvFile(readFileSync(path.join(ROOT, "deploy.env.example"), "utf8"));
    expect(script).not.toMatch(/kiroCliVersion/);
    expect(script).not.toMatch(/^add_opt\s+\w+\s+"\$KIRO_CLI_VERSION"/m);
    expect(Object.keys(example)).not.toContain("KIRO_CLI_VERSION");
  });
});

describe("a parameter of the old setting that is still in SSM", () => {
  it("refuses no deploy and is not passed on", () => {
    const { values, errors } = resolveSettings(config.specs, LEFTOVER);
    expect(errors).toEqual([]);
    expect(values.KIRO_CLI_VERSION).toBeUndefined();
    expect(contextArgs(config.specs, values).join(" ")).not.toContain("kiroCliVersion");
  });

  it("is not refused either when deploy.env still has the line", () => {
    const env = { ...parseEnvFile("KIRO_CLI_VERSION=3.8.0\n"), ...STORED };
    const { values, errors } = resolveSettings(config.specs, env);
    expect(errors).toEqual([]);
    expect(contextArgs(config.specs, values).join(" ")).not.toContain("kiroCliVersion");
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

    it("builds the image from the file, whatever SSM holds", () => {
      const r = synth({
        ...parseEnvFile(readFileSync(path.join(ROOT, "deploy.env.example"), "utf8")),
        ...LEFTOVER,
      });
      expect(r.context.kiroCliVersion).toBeUndefined();
      expect(r.status).toBe(0);
      expect(r.buildArgs.length).toBeGreaterThan(0);
      expect(r.buildArgs.every((a) => a?.KIRO_CLI_VERSION === versionFile)).toBe(true);
      expect(versionFile).not.toBe("3.1.0");
    }, 60_000);
  });

  it("passes no version in a rollback either", async () => {
    const calls: Array<{ cmd: string; args: readonly string[] }> = [];
    const exec: Exec = (cmd, args) => {
      calls.push({ cmd, args });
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
    const { values } = resolveSettings(config.specs, LEFTOVER);
    expect((await target.rollback("0123456789abcdef", values)).ok).toBe(true);
    const cdk = calls.find((c) => c.cmd === "pnpm" && c.args.includes("deploy"));
    const context = (cdk?.args ?? []).filter((_, i, a) => a[i - 1] === "-c");
    expect(context).toContain(`hostedZoneId=${STORED.HOSTED_ZONE_ID}`);
    expect(context.join(" ")).not.toContain("kiroCliVersion");
  });
});

describe("pipeline.sh settings, which copies deploy.env into SSM", () => {
  it("removes the parameter of the old setting, and only that, when deploy.env does not have it", async () => {
    const store = new Map(Object.entries(LEFTOVER));
    const client = {
      send: async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
        const name = cmd.constructor.name;
        if (name === "GetParametersByPathCommand") {
          const prefix = String(cmd.input.Path);
          return { Parameters: [...store].map(([k, v]) => ({ Name: `${prefix}${k}`, Value: v })) };
        }
        if (name === "PutParameterCommand") {
          store.set(String(cmd.input.Name).split("/").pop() as string, String(cmd.input.Value));
        }
        if (name === "DeleteParametersCommand") {
          for (const n of cmd.input.Names as string[]) store.delete(n.split("/").pop() as string);
        }
        return {};
      },
    };
    const result = await publishSettings(
      client as never,
      config.raw.settings.prefix,
      config.specs,
      STORED,
    );
    expect(result.removed).toEqual(["KIRO_CLI_VERSION"]);
    expect(store.has("KIRO_CLI_VERSION")).toBe(false);
    expect(store.has("HOSTED_ZONE_ID")).toBe(true);
  });
});
