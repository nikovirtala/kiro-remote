/**
 * The alarm on failed launches and turns (docs/pipeline.md, "The failure alarm"): what it adds up,
 * when it fires, what its mail says, whom it tells, and that it is held to what the bridge emits.
 */

import { readFileSync } from "node:fs";
import { App, Stack } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { afterEach, describe, expect, test, vi } from "vitest";
import { METRIC_NAMES, Metrics, powertoolsMetricSink } from "../../bridge/src/metrics.ts";
import { NOTIFY_TOPIC_NAME } from "../../pipeline/src/names.ts";
import { FAILURE_ALARM_LOGICAL_PREFIX } from "../../pipeline/src/smoke/checks.ts";
import { KiroRemote, type KiroRemoteProps } from "./construct.ts";
import {
  FAILURE_ALARM_DOCS_URL,
  FAILURE_METRIC_NAMES,
  FAILURE_METRIC_NAMESPACE,
  FAILURE_METRIC_SERVICE,
  failureAlarmDescription,
} from "./failure-alarm.ts";
import { KIRO_CLI_VERSION_FILE, readKiroCliVersion } from "./kiro-cli-version.ts";

const TOPIC = `arn:aws:sns:eu-north-1:111111111111:${NOTIFY_TOPIC_NAME}`;

function synth(extra: Partial<KiroRemoteProps> = {}) {
  const stack = new Stack(new App(), "TestStack", {
    env: { account: "111111111111", region: "eu-north-1" },
  });
  new KiroRemote(stack, "KiroRemote", {
    publicBaseUrl: "https://kiro.example.com",
    cognitoDomainPrefix: "kiro-remote-test",
    allowedRepos: ["acme/*"],
    ...extra,
  });
  return Template.fromStack(stack);
}

type Alarm = {
  Properties: {
    AlarmDescription: string;
    AlarmActions?: string[];
    OKActions?: string[];
    InsufficientDataActions?: string[];
  };
};
const only = (t: Template) => {
  const alarms = t.findResources("AWS::CloudWatch::Alarm");
  expect(Object.keys(alarms)).toHaveLength(1);
  const [id, alarm] = Object.entries(alarms)[0] ?? [];
  return { id: id as string, alarm: alarm as unknown as Alarm };
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("the alarm on failed launches and turns", () => {
  test("is one alarm on the sum of CloudLaunchFailed and CloudTurnFailed, with the dimensions as they are stored", () => {
    const t = synth();
    only(t);
    const stat = (name: string) => ({
      Id: Match.anyValue(),
      MetricStat: {
        Metric: {
          Namespace: "KiroRemote",
          MetricName: name,
          Dimensions: [{ Name: "service", Value: "kiro-remote-bridge" }],
        },
        Period: 3600,
        Stat: "Sum",
      },
      ReturnData: false,
    });
    t.hasResourceProperties("AWS::CloudWatch::Alarm", {
      Metrics: Match.arrayEquals([
        Match.objectLike({ Expression: "launches + turns", ReturnData: true }),
        stat("CloudLaunchFailed"),
        stat("CloudTurnFailed"),
      ]),
    });
    // The expression uses the ids of the two metrics, so a swapped id breaks the sum.
    const metrics = (
      t.findResources("AWS::CloudWatch::Alarm")[only(t).id] as unknown as {
        Properties: {
          Metrics: Array<{ Id: string; MetricStat?: { Metric: { MetricName: string } } }>;
        };
      }
    ).Properties.Metrics;
    expect(
      metrics.filter((m) => m.MetricStat).map((m) => `${m.Id}=${m.MetricStat?.Metric.MetricName}`),
    ).toEqual(["launches=CloudLaunchFailed", "turns=CloudTurnFailed"]);
  });

  test("fires at 2 failures within one hour, and missing data is not breaching", () => {
    synth().hasResourceProperties("AWS::CloudWatch::Alarm", {
      Threshold: 2,
      ComparisonOperator: "GreaterThanOrEqualToThreshold",
      EvaluationPeriods: 1,
      TreatMissingData: "notBreaching",
    });
  });

  test("names the version of packages/bridge/kiro-cli.version, the way the app reads it", () => {
    const version = readKiroCliVersion();
    expect(version).toBe(readFileSync(KIRO_CLI_VERSION_FILE, "utf8").trim());
    const { alarm } = only(synth({ kiroCliVersion: version }));
    const text = alarm.Properties.AlarmDescription;
    expect(text).toContain(`Deployed kiro-cli version: ${version}.`);
    // What it means, that an outage of Kiro looks the same, and how to go back.
    expect(text).toContain("CloudLaunchFailed + CloudTurnFailed");
    expect(text).toMatch(/Kiro itself is down or refusing.*both look the same/);
    expect(text).toContain("revert the commit on main that moved packages/bridge/kiro-cli.version");
    expect(text).toContain("git log -1 -- packages/bridge/kiro-cli.version");
    expect(text).toContain(FAILURE_ALARM_DOCS_URL);
    expect(text).not.toContain("section 'The failure alarm'");
    expect(text).toContain("Nothing was rolled back");
    expect(text.length).toBeLessThanOrEqual(1024); // the longest AlarmDescription CloudWatch takes
  });

  test("stays under CloudWatch's limit of 1024 characters, whatever the version", () => {
    for (const version of [undefined, "3.14.0", "10.100.1000", "999999.999999.999999"])
      expect(failureAlarmDescription(version).length, String(version)).toBeLessThanOrEqual(1024);
    // The text that CloudFormation gets is the one that was measured.
    expect(
      only(synth({ kiroCliVersion: "10.100.1000" })).alarm.Properties.AlarmDescription.length,
    ).toBeLessThanOrEqual(1024);
  });

  test("changes its text with the version, so a deploy or a rollback moves it", () => {
    const a = only(synth({ kiroCliVersion: "3.14.0" })).alarm.Properties.AlarmDescription;
    const b = only(synth({ kiroCliVersion: "3.13.2" })).alarm.Properties.AlarmDescription;
    expect(a).toContain("version: 3.14.0.");
    expect(b).toContain("version: 3.13.2.");
    expect(a.replace("3.14.0", "x")).toBe(b.replace("3.13.2", "x"));
    expect(failureAlarmDescription(undefined)).toContain("version: unknown.");
  });

  test("tells the topic it is given on ALARM only, and nobody without one", () => {
    const withTopic = only(synth({ failureAlarmTopicArn: TOPIC })).alarm.Properties;
    expect(withTopic.AlarmActions).toEqual([TOPIC]);
    expect(withTopic.OKActions).toBeUndefined();
    expect(withTopic.InsufficientDataActions).toBeUndefined();

    const without = only(synth()).alarm.Properties;
    expect(without.AlarmActions).toBeUndefined();
    expect(without.OKActions).toBeUndefined();
  });

  test("only notifies: no action but the topic's, so it rolls back and freezes nothing", () => {
    const t = synth({ failureAlarmTopicArn: TOPIC });
    for (const alarm of Object.values(t.findResources("AWS::CloudWatch::Alarm"))) {
      const actions = (alarm as unknown as Alarm).Properties.AlarmActions ?? [];
      expect(actions.every((a) => a.startsWith("arn:aws:sns:"))).toBe(true);
    }
    t.resourceCountIs("AWS::CloudWatch::Alarm", 1);
  });

  test("has the logical id that the smoke check looks for", () => {
    expect(only(synth()).id.startsWith(FAILURE_ALARM_LOGICAL_PREFIX)).toBe(true);
  });
});

describe("the alarm and what the bridge emits", () => {
  test("both metric names are bridge metrics, and the default sink writes them in the alarm's namespace and dimension", () => {
    vi.stubEnv("POWERTOOLS_DEV", "true");
    vi.stubEnv("POWERTOOLS_METRICS_DISABLED", "false");
    // The environment of the deployed function, which names the namespace as well.
    vi.stubEnv("POWERTOOLS_METRICS_NAMESPACE", "KiroRemote");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const metrics = new Metrics(powertoolsMetricSink());
    for (const name of FAILURE_METRIC_NAMES) {
      expect(METRIC_NAMES).toContain(name);
      metrics.count(name);
    }
    metrics.flush();

    const records = log.mock.calls.map((c) => JSON.parse(String(c[0])));
    const emf = records.flatMap((r) => r._aws.CloudWatchMetrics.map((m: unknown) => ({ r, m })));
    expect(emf).toHaveLength(1);
    const { r, m } = emf[0] as {
      r: Record<string, unknown>;
      m: {
        Namespace: string;
        Dimensions: string[][];
        Metrics: Array<{ Name: string; Unit: string }>;
      };
    };
    expect(m.Namespace).toBe(FAILURE_METRIC_NAMESPACE);
    expect(m.Dimensions).toEqual([["service"]]);
    expect(r.service).toBe(FAILURE_METRIC_SERVICE);
    for (const name of FAILURE_METRIC_NAMES) {
      expect(m.Metrics.map((x) => x.Name)).toContain(name);
      expect(r[name]).toBe(1);
    }
    // And the template names exactly these.
    const t = synth();
    for (const name of FAILURE_METRIC_NAMES)
      t.hasResourceProperties("AWS::CloudWatch::Alarm", {
        Metrics: Match.arrayWith([
          Match.objectLike({
            MetricStat: Match.objectLike({
              Metric: {
                Namespace: m.Namespace,
                MetricName: name,
                Dimensions: [{ Name: "service", Value: r.service }],
              },
            }),
          }),
        ]),
      });
  });
});
