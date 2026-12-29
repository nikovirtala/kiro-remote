/**
 * The alarm on failed launches and turns (docs/pipeline.md, "The failure alarm").
 *
 * The kiro-cli version moves by itself (ADR swnfpgv2), and `ci` cannot run a real turn: a version
 * that starts and then breaks turns is found by a real session. This alarm sends one mail when two or
 * more launches and turns fail within an hour, and its description, which the mail carries, names the
 * version that is deployed. It only notifies: an outage of Kiro raises the same two metrics, so
 * nothing rolls back and nothing freezes the pipeline on it.
 */

import { Duration } from "aws-cdk-lib";
import {
  Alarm,
  ComparisonOperator,
  MathExpression,
  Metric,
  TreatMissingData,
} from "aws-cdk-lib/aws-cloudwatch";
import { SnsAction } from "aws-cdk-lib/aws-cloudwatch-actions";
import { Topic } from "aws-cdk-lib/aws-sns";
import type { Construct } from "constructs";

/**
 * What the bridge emits, as it is stored: namespace `KiroRemote`, no dimension of its own, and the
 * `service` dimension that Powertools adds (packages/bridge/src/metrics.ts). A test runs the bridge's
 * own metric sink and holds these three to what it writes.
 */
export const FAILURE_METRIC_NAMESPACE = "KiroRemote";
export const FAILURE_METRIC_SERVICE = "kiro-remote-bridge";
export const FAILURE_METRIC_NAMES = ["CloudLaunchFailed", "CloudTurnFailed"] as const;

/** Two failures, launches and turns together, in the last hour. One failed turn alone sends no mail. */
export const FAILURE_THRESHOLD = 2;
export const FAILURE_PERIOD = Duration.hours(1);

/** The construct id of the alarm. The smoke check finds it by the logical id this makes. */
export const FAILURE_ALARM_ID = "KiroCliFailuresAlarm";

/** The section of the runbook that the mail points to. */
export const FAILURE_ALARM_DOCS_URL =
  "https://github.com/nikovirtala/kiro-remote/blob/main/docs/pipeline.md#the-failure-alarm";

/** What the mail says. CloudWatch puts the description in the mail, so the version is in it. */
export function failureAlarmDescription(kiroCliVersion: string | undefined): string {
  return [
    `kiro-remote: ${FAILURE_THRESHOLD} or more cloud launches and turns failed within one hour (CloudLaunchFailed + CloudTurnFailed, namespace ${FAILURE_METRIC_NAMESPACE}, service ${FAILURE_METRIC_SERVICE}).`,
    `Deployed kiro-cli version: ${kiroCliVersion ?? "unknown"}.`,
    "Either this version breaks real turns, or Kiro itself is down or refusing (its limit of 10 active sessions, a monthly usage limit): both look the same here.",
    "Nothing was rolled back, and the pipeline is not frozen.",
    "To go back, revert the commit on main that moved packages/bridge/kiro-cli.version (one line). Find it with: git log -1 -- packages/bridge/kiro-cli.version. The pipeline deploys the revert and this text then names the old version.",
    `Read first: ${FAILURE_ALARM_DOCS_URL}`,
  ].join(" ");
}

export interface FailureAlarmProps {
  /** The version of packages/bridge/kiro-cli.version that this synth builds the bridge image from. */
  kiroCliVersion?: string | undefined;
  /** The SNS topic that is told. Without it the alarm exists and notifies nobody. */
  topicArn?: string | undefined;
}

export function addFailureAlarm(scope: Construct, props: FailureAlarmProps): Alarm {
  const [launch, turn] = FAILURE_METRIC_NAMES.map(
    (metricName) =>
      new Metric({
        namespace: FAILURE_METRIC_NAMESPACE,
        metricName,
        dimensionsMap: { service: FAILURE_METRIC_SERVICE },
        statistic: "Sum",
        period: FAILURE_PERIOD,
      }),
  ) as [Metric, Metric];

  const alarm = new Alarm(scope, FAILURE_ALARM_ID, {
    alarmDescription: failureAlarmDescription(props.kiroCliVersion),
    // A time with no failure has no data point, and metric math counts a missing value as 0.
    metric: new MathExpression({
      expression: "launches + turns",
      usingMetrics: { launches: launch, turns: turn },
      label: "failed launches and turns",
      period: FAILURE_PERIOD,
    }),
    threshold: FAILURE_THRESHOLD,
    evaluationPeriods: 1,
    comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
    treatMissingData: TreatMissingData.NOT_BREACHING,
  });
  if (props.topicArn) {
    alarm.addAlarmAction(
      new SnsAction(Topic.fromTopicArn(scope, "FailureAlarmTopic", props.topicArn)),
    );
  }
  return alarm;
}
