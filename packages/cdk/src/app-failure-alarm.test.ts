/**
 * How `bin/app.ts` hands the pipeline's topic to the alarm on failed launches and turns. The app is
 * run as the CDK CLI runs it. A mistake here would show after the hand deploy as a failed smoke
 * check ("the alarm tells the pipeline's topic"), which rolls back and freezes the pipeline.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PROVENANCE_CONTEXT } from "@nikovirtala/deployment/cdk";
import { afterAll, describe, expect, test } from "vitest";
import { NOTIFY_TOPIC_NAME, REGION } from "../../pipeline/src/names.ts";

const app = fileURLToPath(new URL("../bin/app.ts", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "app-failure-alarm-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const ACCOUNT = "111122223333";
const PROVENANCE = {
  [PROVENANCE_CONTEXT.commit]: "9bb4f62677da076832417924196766b5006babdb",
  [PROVENANCE_CONTEXT.repositoryUrl]: "https://github.com/nikovirtala/kiro-remote",
  [PROVENANCE_CONTEXT.environment]: "production",
};

function alarmActions(context: Record<string, string>, env: Record<string, string>) {
  const out = mkdtempSync(join(dir, "out-"));
  const r = spawnSync(process.execPath, [app], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "",
      CDK_OUTDIR: out,
      CDK_CONTEXT_JSON: JSON.stringify({
        publicBaseUrl: "https://kiro-remote.example.test",
        cognitoDomainPrefix: "kiro-remote-test",
        allowedRepos: "*/*",
        ...context,
      }),
      ...env,
    },
  });
  expect(r.status, r.stderr).toBe(0);
  const file = join(out, "KiroRemoteStack.template.json");
  expect(existsSync(file)).toBe(true);
  const alarms = Object.values(
    (
      JSON.parse(readFileSync(file, "utf8")) as {
        Resources: Record<string, { Type: string; Properties: { AlarmActions?: string[] } }>;
      }
    ).Resources,
  ).filter((r) => r.Type === "AWS::CloudWatch::Alarm");
  expect(alarms).toHaveLength(1);
  return alarms[0]?.Properties.AlarmActions;
}

describe("the app and the alarm's topic", () => {
  test("a deploy of the pipeline (provenance, account, the pipeline's region) tells the pipeline's topic", () => {
    expect(
      alarmActions(PROVENANCE, { CDK_DEFAULT_ACCOUNT: ACCOUNT, CDK_DEFAULT_REGION: REGION }),
    ).toEqual([`arn:aws:sns:${REGION}:${ACCOUNT}:${NOTIFY_TOPIC_NAME}`]);
  }, 120_000);

  test("without the provenance keys the alarm has no action", () => {
    expect(
      alarmActions({}, { CDK_DEFAULT_ACCOUNT: ACCOUNT, CDK_DEFAULT_REGION: REGION }),
    ).toBeUndefined();
  }, 120_000);

  test("without an account, or in another region, it has none either", () => {
    expect(alarmActions(PROVENANCE, { CDK_DEFAULT_REGION: REGION })).toBeUndefined();
    expect(
      alarmActions(PROVENANCE, { CDK_DEFAULT_ACCOUNT: ACCOUNT, CDK_DEFAULT_REGION: "us-east-1" }),
    ).toBeUndefined();
  }, 120_000);
});
