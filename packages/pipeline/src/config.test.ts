/**
 * deploy.toml (read by @nikovirtala/deployment in the pipeline's build) and the names the pipeline
 * stack uses (names.ts) must agree, and the settings schema must say what scripts/deploy.sh does:
 * the same keys, the same -c names, and every setting deploy.sh requires REQUIRED here too.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { loadConfig, parseEnvFile, resolveSettings } from "@nikovirtala/deployment";
import { describe, expect, it } from "vitest";
import {
  DNS_STACK_NAME,
  FREEZE_PARAMETER,
  GITHUB_TOKEN_SECRET,
  LEDGER_TABLE_NAME,
  NOTIFY_TOPIC_NAME,
  PIPELINE_NAME,
  REGION,
  ROLE_NAMES,
  SERVICE_STACK_NAME,
  SETTINGS_PREFIX,
  TASK_ROLE_PREFIX,
} from "./names.ts";

const ROOT = path.resolve(import.meta.dirname, "..", "..", "..");
const config = loadConfig(path.join(ROOT, "deploy.toml"));
const deployTomlText = fs.readFileSync(path.join(ROOT, "deploy.toml"), "utf8");
const script = fs.readFileSync(path.join(ROOT, "scripts", "deploy.sh"), "utf8");
const example = fs.readFileSync(path.join(ROOT, "deploy.env.example"), "utf8");

/**
 * Settings that deploy.toml still names and deploy.sh no longer passes: the version of kiro-cli is
 * packages/bridge/kiro-cli.version now. The pipeline still passes the stored value, because a
 * rollback to a commit older than the one that moved the version needs it (kiro-cli-version.test.ts).
 * Remove it here, with its entry in deploy.toml, when that entry goes.
 */
const TRANSITIONAL = ["KIRO_CLI_VERSION"];

describe("deploy.toml and the pipeline stack", () => {
  it("name the same ledger, flag, settings, roles, topic, token, pipeline and stacks", () => {
    const r = config.raw;
    expect(r.project).toMatchObject({
      name: "kiro-remote",
      region: REGION,
      environment: "production",
      repository: "nikovirtala/kiro-remote",
    });
    expect(r.pipeline.name).toBe(PIPELINE_NAME);
    expect(r.ledger.table).toBe(LEDGER_TABLE_NAME);
    expect(r.freeze.parameter).toBe(FREEZE_PARAMETER);
    expect(r.settings.prefix).toBe(SETTINGS_PREFIX);
    expect(r.roles).toEqual({
      deploy: ROLE_NAMES.deploy,
      smoke: ROLE_NAMES.smoke,
      task_prefix: TASK_ROLE_PREFIX,
    });
    expect(r.notify.topic).toBe(NOTIFY_TOPIC_NAME);
    expect(r.provenance.github_token_secret).toBe(GITHUB_TOKEN_SECRET);
    expect(r.target.stacks).toEqual([DNS_STACK_NAME, SERVICE_STACK_NAME]);
    expect(r.target.cdk).toEqual([
      "pnpm",
      "--filter",
      "@nikovirtala/kiro-remote-cdk",
      "exec",
      "cdk",
    ]);
    expect(r.preflight).toContainEqual({ kind: "stack", name: SERVICE_STACK_NAME });
    // The bridge image's build context excludes **/cdk.out and nothing like it (BRIDGE_IMAGE_EXCLUDES).
    expect(r.target.output).toBe("cdk.out");
  });

  it("pass no rollback trigger: the stack's alarm on failed launches and turns only notifies, since an outage of Kiro raises it as a bad kiro-cli version does", () => {
    expect(config.raw.target.rollback_triggers).toEqual([]);
    // A trigger would also need cloudwatch:DescribeAlarms and DescribeAlarmHistory for the deploy role.
    expect(deployTomlText).toMatch(/^rollback_triggers = \[\]$/m);
    expect(deployTomlText).not.toContain("has no CloudWatch alarms");
  });
});

describe("the settings schema and scripts/deploy.sh", () => {
  // Every `add_opt <context> "$<KEY>"` line: the -c flags deploy.sh passes, and the key each comes from.
  const passed = [...script.matchAll(/^add_opt\s+(\w+)\s+"\$(\w+)"/gm)].map((m) => ({
    context: m[1] as string,
    key: m[2] as string,
  }));

  it("name the same keys, as the same -c context keys", () => {
    expect(passed.length).toBeGreaterThan(10);
    expect(
      config.specs
        .filter((s) => !TRANSITIONAL.includes(s.key))
        .map((s) => ({ context: s.context, key: s.key }))
        .sort((a, b) => a.key.localeCompare(b.key)),
    ).toEqual([...passed].sort((a, b) => a.key.localeCompare(b.key)));
  });

  it("do not name the version of kiro-cli in deploy.sh any more, except to ignore a leftover", () => {
    for (const key of TRANSITIONAL) {
      expect(script).not.toMatch(new RegExp(`^add_opt\\s+\\w+\\s+"\\$${key}"`, "m"));
      expect(script, key).not.toMatch(new RegExp(`\\[ -n "\\$${key}" \\] \\|\\| die`));
    }
    expect(script).toMatch(/kiro-cli-version\.sh/);
    expect(script).toMatch(/does not change the build/);
  });

  it("tell whoever has a KIRO_CLI_VERSION line to keep it, as the runbook, AGENTS.md and the decision do", () => {
    // The warning's own text: it must not say the line is obsolete or to remove it, because
    // `pipeline.sh settings` deletes the SSM parameter when the line is gone, and a rollback to a
    // commit older than the one that moved the version needs that parameter.
    const warning = /printf 'WARNING: KIRO_CLI_VERSION=%s[^']*'/.exec(script)?.[0] ?? "";
    expect(warning).toContain("does not change the build");
    expect(warning).toContain(
      "Keep the line in deploy.env until docs/pipeline.md#the-kiro-cli-version says it can go",
    );
    expect(warning).toContain(
      "./scripts/pipeline.sh settings deletes the SSM parameter when the line is gone",
    );
    expect(warning).toContain("a rollback to an older commit needs that parameter");
    expect(warning).not.toMatch(/obsolete|remove the line|no effect/i);
    // BRIDGE_MODE really is obsolete: its warning stays as it was.
    expect(script).toContain("BRIDGE_MODE in %s is obsolete and ignored");
    // Every text that speaks of the line agrees, and the section they point to exists.
    const read = (f: string) => fs.readFileSync(path.join(ROOT, f), "utf8");
    expect(read("docs/pipeline.md")).toMatch(/^## The kiro-cli version$/m);
    for (const f of ["deploy.env.example", "docs/deploy.md", "docs/pipeline.md", "AGENTS.md"]) {
      const text = read(f);
      expect(text, f).toMatch(/keep|stays|still/i);
      expect(text, f).not.toMatch(
        /KIRO_CLI_VERSION[^\n]*(has no effect|is obsolete|remove the line)/i,
      );
    }
    expect(read("AGENTS.md")).toContain(
      "never run `./scripts/pipeline.sh settings` without the line in `deploy.env`",
    );
  });

  it("make REQUIRED every setting deploy.sh refuses to deploy without, each with its effect", () => {
    const dies = [...script.matchAll(/\[ -n "\$(\w+)" \] \|\| die "\1 is not set/g)].map(
      (m) => m[1] as string,
    );
    // deploy.sh refuses no deploy for a missing version setting any more: the version is a file.
    expect(dies).toEqual([]);
    const required = config.specs.filter((s) => s.required);
    for (const key of [...dies, "HOSTED_ZONE_ID"])
      expect(
        required.map((s) => s.key),
        key,
      ).toContain(key);
    for (const s of required) expect(s.required, s.key).toMatch(/[Ww]ithout it|deploy without it/);
    // deploy.sh's conditional rule: DNS_ZONE_NAME and CUSTOM_DOMAIN_NAME set, HOSTED_ZONE_ID not.
    expect(script).toMatch(
      /if \[ -n "\$DNS_ZONE_NAME" \] && \[ -n "\$CUSTOM_DOMAIN_NAME" \] && \[ -z "\$HOSTED_ZONE_ID" \]/,
    );
    expect(config.specs.find((s) => s.key === "HOSTED_ZONE_ID")?.requiredWhen).toEqual([
      "DNS_ZONE_NAME",
      "CUSTOM_DOMAIN_NAME",
    ]);
  });

  it("default what deploy.sh defaults, to the same values", () => {
    for (const m of script.matchAll(/^(\w+)="\$\{\1:?-([^$}]*)\}"/gm)) {
      const [, key, value] = m as unknown as [string, string, string];
      const spec = config.specs.find((s) => s.key === key);
      if (!spec || value === "") continue;
      expect(spec.default, key).toBe(value);
    }
    for (const m of script.matchAll(/^(\w+)="\$\{\1:?-\$DEFAULT_DOMAIN\}"/gm)) {
      expect(config.specs.find((s) => s.key === m[1])?.default, m[1]).toBe(
        "kiro-remote.nikovirtala.dev",
      );
    }
  });

  it("document every setting in deploy.env.example, and a filled-in example resolves", () => {
    for (const s of config.specs.filter((s) => !TRANSITIONAL.includes(s.key)))
      expect(example, s.key).toMatch(new RegExp(`^${s.key}=`, "m"));
    for (const key of TRANSITIONAL) expect(example, key).not.toMatch(new RegExp(`^${key}=`, "m"));
    const env = {
      ...parseEnvFile(example),
      HOSTED_ZONE_ID: "Z0123456789ABCDEFGHIJ",
      GITHUB_APP_SECRET_ARN:
        "arn:aws:secretsmanager:eu-north-1:827333031966:secret:kiro-remote/github-app-AbC123",
    };
    expect(resolveSettings(config.specs, env).errors).toEqual([]);
    expect(
      resolveSettings(config.specs, parseEnvFile(example)).errors.map((e) => e.split(" ")[0]),
    ).toEqual(["HOSTED_ZONE_ID", "GITHUB_APP_SECRET_ARN"]);
  });
});
