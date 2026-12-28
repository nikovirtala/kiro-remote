# Alarm on failed launches and turns, with the kiro-cli version that is running, and no rollback

## Goal
A CloudWatch alarm on the existing metrics CloudLaunchFailed and CloudTurnFailed that notifies a person and says which kiro-cli version is running (the bridge image's KIRO_CLI_VERSION), so that a version that starts, passes `engine check` and then breaks real turns is noticed after the daily workflow has merged it. The alarm only notifies: it does not roll back.

## Notes
The daily workflow that moves packages/bridge/kiro-cli.version merges a minor or patch version when `ci` is green. `ci` starts the engine with a dummy key and cannot run a real turn: there is no Kiro key in CI and no real Kiro session after a deploy (docs/pipeline.md, "The kiro-cli version"). Nothing rolls back on the alarm, because an outage of Kiro looks the same as a bad version: both raise the same two metrics. A person reads the version in the notification, and going back is a revert of the one line. The notification should name the running version without reading session data (the smoke role and the notification must not hold data: ids, counts and names only). Open questions: where the version is read from for the alarm (the image's KIRO_CLI_VERSION on the bridge functions' configuration, or a metric dimension), and the threshold and period that a single failed turn does not trip.

## Done when
- An alarm on CloudLaunchFailed and CloudTurnFailed exists in the stack, with the thresholds and period stated in the docs.
- Its notification names the kiro-cli version that is running.
- Nothing rolls back or freezes the pipeline on it, and the docs say why (an outage of Kiro looks the same as a bad version).
- A test or smoke check shows the alarm and its notification target are in the deployed stack.
