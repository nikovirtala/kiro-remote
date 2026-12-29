# Show in a smoke check that alarms may publish to the pipeline's topic

## Goal
A smoke check shows that CloudWatch alarms of the account may publish to the topic kiro-remote-deployment, so that a skipped hand deploy of the pipeline stack does not leave the build's alarm and the failure alarm silent without a word.

## Notes
Before the topic policy of PR #108, the build's alarm kiro-remote-deploy-pipeline-build-failed went to ALARM on 2026-12-25 and its action failed with 'CloudWatch Alarms is not authorized to perform: SNS:Publish'; nobody saw it. The failure alarm's smoke check reads the alarm and its actions, not the topic's policy, and reports only INFO while the smoke role cannot read alarms. Reading the policy needs sns:GetTopicAttributes in the smoke role (a change of the pipeline stack, deployed by hand first), or the alarm's action history, which needs cloudwatch:DescribeAlarmHistory. Not built in PR #108.

## Done when
A smoke check fails, or reports INFO with the instruction, when the topic's policy does not let the account's alarms publish, and the smoke role and its simulation cases hold the new read.
