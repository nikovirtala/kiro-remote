# The deploy pipeline

Every merge to `main` deploys kiro-remote (`KiroRemoteDnsStack` and `KiroRemoteStack`), runs the smoke checks, runs the pending one-off deployment tasks, and on a failure rolls back and freezes itself. A person no longer deploys by hand, except through the break-glass path below.

The run is [`@nikovirtala/deployment`](https://github.com/nikovirtala/ark/tree/main/packages/deployment), an ark member extracted from longplay's platform pipeline ([its design](https://github.com/nikovirtala/ark/blob/main/docs/04-deployment-v1.md)). Here: `deploy.toml` (every name the run uses, and the settings schema), `packages/pipeline` (the pipeline stack, its own CDK app; the smoke checks; the policy simulation), `tasks/` (the deployment tasks), `scripts/pipeline.sh` (the commands).

## What happens on a merge

```text
GitHub (push to main) → CodeConnections → CodePipeline V2 (SUPERSEDED) → one stage, one CodeBuild action
```

| #   | Step                                                                                                                                                                                                       | As                                          | If it fails                                                  |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- | ------------------------------------------------------------ |
| 1   | The pipeline starts on a push to `main`. One run at a time, and a run waiting behind another is replaced by a newer one (SUPERSEDED)                                                                       | CodePipeline                                |                                                              |
| 2   | **Freeze flag.** If `/kiro-remote/deployment/frozen` exists, or cannot be read, the run stops at once and says `PIPELINE FROZEN`, before anything is installed                                             | the runner                                  | the run fails, nothing is deployed                           |
| 3   | **Check.** Node and pnpm from `.mise.toml`, `pnpm install --frozen-lockfile`, `pnpm check` (lint, type-check, tests)                                                                                       | the runner                                  | nothing is deployed, nothing is frozen                       |
| 4   | **Settings and preflight.** The settings from SSM against the schema in `deploy.toml`, then deploy.sh's guards: `KiroRemoteStack` exists in `eu-north-1`, and the GitHub App secret exists (its name only) | the deploy role                             | refused: nothing deployed, nothing frozen, the topic is told |
| 5   | **Synth** of both stacks with the settings and the provenance (the commit, the repository, the environment)                                                                                                | the deploy role                             | refused, as above                                            |
| 6   | **Deploy** both stacks (`cdk deploy`, as `deploy.sh` does). Rollback triggers: none, because the service's one alarm only notifies ([why](#the-failure-alarm))                                             | the deploy role                             | freeze, roll back, notify                                    |
| 7   | **Smoke.** `packages/pipeline/scripts/smoke.ts --json`                                                                                                                                                     | the smoke role (read-only, no session data) | freeze, roll back, notify                                    |
| 8   | **Deployment tasks.** Every file in `tasks/` whose id is not in the ledger, in order, each with a dry run first, each as the role it declares                                                              | the task roles                              | freeze, notify, **no rollback**                              |
| 9   | **Success.** The commit becomes the last good one                                                                                                                                                          | the runner                                  |                                                              |

On a failed deploy or smoke check the run sets the freeze flag **first**, then deploys the last good commit from a `git worktree` of it with the same settings, then publishes what failed to the topic `kiro-remote-deployment`. Each run that gets past the flag is also a [GitHub deployment](https://github.com/nikovirtala/kiro-remote/deployments) of its commit to `production`: in progress, then success, failure (a failed deploy, smoke check or task) or error (refused); a success marks the earlier ones inactive.

Every function of the service gets `OTEL_RESOURCE_ATTRIBUTES` with `vcs.ref.head.revision`, `vcs.repository.url.full`, `deployment.environment.name` and `service.version`, and the loggers put them on every log line, so a log line says which commit wrote it. A deploy with `deploy.sh` stamps nothing: a smoke run by hand then fails on it, which is how a deploy by hand shows up, and the next pipeline deploy stamps the functions again.

## The settings: copy `deploy.env` into SSM

```sh
./scripts/pipeline.sh settings
```

It copies the settings of `deploy.env` that `deploy.toml` lists (the keys `deploy.sh` maps to `-c` flags) into `/kiro-remote/deployment/settings/` and removes parameters the file no longer sets. It refuses, and writes nothing, when a REQUIRED one is missing: `HOSTED_ZONE_ID` (while the DNS zone and the custom domain are on), and `GITHUB_APP_SECRET_ARN`. The last one is REQUIRED only in the pipeline: a deploy without it removes GitHub wake, and the pipeline deploys with no one watching the diff. `AWS_PROFILE`, `AWS_ACCOUNT_ID` and `AWS_REGION` are `deploy.sh`'s own and are not copied. The version of kiro-cli is not a setting: [see below](#the-kiro-cli-version).

SSM cannot hold a blank value, so the pipeline cannot turn off what `deploy.sh` turns off with a blank (`CUSTOM_DOMAIN_NAME=`, `DNS_ZONE_NAME=`): it uses the default. Secrets are never settings: a setting names a secret, and the pipeline never reads its value.

## The kiro-cli version

The version of kiro-cli whose engine the bridge image runs is one line of the repository, [`packages/bridge/kiro-cli.version`](../packages/bridge/kiro-cli.version), and not a deploy setting. A pull request moves it, job `engine check` of CI builds the image from it and proves that the engine starts and answers the way the bridge needs ([the smoke](testing.md#building-the-bridge-image-and-the-engine-smoke)), the merge deploys it, and a rollback deploys the old version with the old commit, because the last good commit carries its own file. Nobody has to open that pull request: [a scheduled workflow does](#the-daily-move). What a deploy shows: every bridge function runs the image built from the commit's file, and reports the version through the image's `KIRO_CLI_VERSION` (`GET /v1/capabilities`, and the MCP tool `kiro_capabilities`, once the caps publisher has run).

No smoke check compares the image with the file: the smoke role can read a function's configuration, but not the image (that needs `ecr:BatchGetImage`) or the stack's template (`cloudformation:GetTemplate`), and neither is in its role, so the check is left out. CI proves it before the merge instead: the engine check fails when the built image is not of the version in the file.

**The old setting.** SSM still holds `/kiro-remote/deployment/settings/KIRO_CLI_VERSION` (it held `3.1.0` when the version moved into the repository), and `deploy.env` may still have the line. Neither decides anything. The CDK app ignores `-c kiroCliVersion` and the environment, says `ignoring ...` in the run's log when one is set, and builds from the file. `deploy.sh` ignores the line too, and its warning says to keep it until this section says it can go. `deploy.toml` still names the setting, as an optional one with no pattern, so no value or absence of it can refuse a deploy.

It is kept for one reason. A failed deploy or smoke check deploys the last good commit from a `git worktree` of it, with the settings the run resolved from `deploy.toml` of the commit being deployed. Until the commit that moved the version into the repository is itself the last good commit, the last good commit is an older one, and its app refuses to synthesize without `-c kiroCliVersion`. So nothing removes the parameter, the entry in `deploy.toml`, or the line in `deploy.env`, and `./scripts/pipeline.sh settings` must not be run with that line removed from `deploy.env` (it deletes parameters the file no longer sets).

**When it can go,** `needs-niko`: after `./scripts/pipeline.sh status` shows a last good commit that is this change or a later one (the run ended `DONE: <sha> is the last good commit`). Then, in this order:

1. A pull request removes the entry `KIRO_CLI_VERSION` from `deploy.toml` and from `TRANSITIONAL` in `packages/pipeline/src/config.test.ts`, and the notes on it (`packages/pipeline/src/kiro-cli-version.test.ts`, this section).
2. Remove the line from `deploy.env` and run `./scripts/pipeline.sh settings`, which deletes the parameter from SSM.

### The daily move

The workflow [`kiro-cli-version.yml`](../.github/workflows/kiro-cli-version.yml) runs once a day (04:23 UTC) and on `workflow_dispatch`. The decision and the alternatives are in the ADR "Move the kiro-cli version with a scheduled workflow that opens a pull request, and merge minor and patch versions on a green ci".

1. Job `is there a newer kiro-cli?` (no secret) runs [`scripts/kiro-cli-latest.mjs`](../scripts/kiro-cli-latest.mjs). It reads `https://prod.download.cli.kiro.dev/stable/latest/manifest.json`, accepts only a `version` of three plain numbers, compares it as numbers with our file (read through `scripts/kiro-cli-version.sh`), and writes one of these lines to the log and the job summary:

   | Line                                                           | Outcome          | What follows                                |
   | -------------------------------------------------------------- | ---------------- | ------------------------------------------- |
   | `kiro-cli X is the latest, and it is the one we use`           | `same`           | nothing                                     |
   | `Kiro's latest stable kiro-cli is X, which is older than ours` | `older`          | nothing: it never goes back                 |
   | `kiro-cli X is a new minor version` or `a new patch version`   | `minor`, `patch` | a pull request that merges on a green `ci`  |
   | `kiro-cli X is a new major version`                            | `major`          | a pull request that waits for a person      |
   | `kiro-cli X is newer than ours, but it is not served yet`      | `not-served`     | nothing, no error: the next day tries again |

   A version is served when the package that the image build downloads answers. The build pipes Kiro's [install script](https://cli.kiro.dev/install) with `--version X`: for a given version it reads `stable/index.json`, and on Linux it takes `kirocli-aarch64-linux-musl.zip`, because the image is built for linux/arm64 on Amazon Linux 2023 (glibc 2.34) and the script takes the glibc package only from glibc 2.39 on aarch64. So the script asks that the manifest lists that package, that `index.json` lists it with the same checksum, and that `stable/X/kirocli-aarch64-linux-musl.zip` answers a `HEAD`. A manifest that cannot be reached, is not JSON, has no list of packages or has a `version` that is not three plain numbers fails the run, and the message says what was read (printable characters only, at most 80).

2. Job `open the pull request`, in the environment `kiro-cli-version`, first checks that the token works ([`scripts/kiro-cli-token-check.mjs`](../scripts/kiro-cli-token-check.mjs): a read of the pull requests and of the version file, on every run, so that an expired token is seen on the day it stops working and not on the day a version needs it; it warns when fewer than 14 days are left, or when it cannot read the date GitHub gives). The check only reads: GitHub documents no way to ask what a fine-grained token may write without writing ([the header `X-Accepted-GitHub-Permissions`](https://docs.github.com/en/rest/using-the-rest-api/troubleshooting-the-rest-api) tells what an endpoint needs, not what a token holds), so a read-only token passes it, and the day a version arrives the push or the pull request call fails and names the permission that is missing. For a newer, served version it then runs [`scripts/kiro-cli-pr.mjs`](../scripts/kiro-cli-pr.mjs):
   - One branch, `kiro-cli/version`, made from `main`, with one commit `build(bridge): use kiro-cli X` by `github-actions[bot]` that changes only the version file, and one pull request. `ci` runs on it like on any other, and the ruleset `main` requires `ci`.
   - Minor and patch: `gh pr merge --auto --rebase --match-head-commit <sha>`. `--match-head-commit` is checked once, when auto-merge is turned on: it fails if the branch has moved since the workflow pushed it. After that GitHub merges the head of the pull request when `ci` is green on it, whatever that head is: a later push by anyone with write access keeps auto-merge on. The pipeline deploys the merge. When the checks are green already, GitHub merges at once; the workflow reads the pull request back and says which of the two happened. When `ci` is red the pull request stays open, and the failing job is the one named in its checks.
   - Major: no auto-merge, and the body says that a person decides. Minor, patch or major is worked out from the two versions, and the run stops when the check job said otherwise. Auto-merge that an earlier version had is turned off, and read back as off, before the branch is pushed or the pull request is edited; when it cannot be, the run stops without pushing.
   - A version that the version file on `main` has held, and holds no longer, is never proposed again: a revert, or a move by hand and back, is final for that version, and the run says so and ends green. The git history of the file on `main` decides, not the pull requests. A later version is proposed as usual.
   - To hold a pull request, mark it as a draft (`gh pr ready --undo <n>`): the workflow leaves a draft alone, says so, and does not move it to a newer version, while turning auto-merge off by hand is undone by the next run.
   - A run again is safe. An open pull request for the same version is left alone, except that auto-merge is turned on (or off, for a major) when it is not what the version needs. An open one for an older version moves to the new one: branch, title and body. One that a person closed without a merge is not opened again for that version, and a newer version opens one. A commit on the branch that the workflow did not make is a person's: it is never overwritten, and the run says so and stops. While a pull request is open for the branch that is a warning; with none open the run is red, because no version is proposed until a person merges the commit or deletes the branch. Closing the pull request is not enough, since the commit stays on the branch. An open pull request for the same version whose body does not hold the marker of that version (`<!-- kiro-cli-version: X -->`) gets its title and body repaired first, and a title that a person changed is left alone while the marker is there; and one of the workflow for a version that `main` held and left gets auto-merge turned off. Reads of GitHub right after a write are tried again a few times, about 2 seconds apart, and the run fails when the state never shows. Two runs never work at the same time (`concurrency`).
   - Auto-merge that cannot be turned on fails the run, says which setting is missing, and leaves the pull request open.

**What `ci` proves, and what it does not.** `ci` proves that the image builds from the new version and that its engine starts, answers `initialize`, `session/prompt` and `session/new` the way the bridge needs, as the image's own user and as a non-root user. It does not prove that a real turn works: there is no Kiro key in CI and no real session after a deploy. A version that starts and breaks real turns is found by a real session, and going back is a revert of the one line, which the pipeline deploys like any merge.

**What it needs.** Four settings, none in the repository, each a step of the pull request that added the workflow (`needs-niko`):

| What                                                           | Where                                       | How to read it                                                                                                                                                                                                                                        |
| -------------------------------------------------------------- | ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The environment `kiro-cli-version`, for the branch `main` only | repository Settings, Environments           | `gh api repos/nikovirtala/kiro-remote/environments/kiro-cli-version --jq '.deployment_branch_policy'` and `gh api repos/nikovirtala/kiro-remote/environments/kiro-cli-version/deployment-branch-policies --jq '.branch_policies[] \| [.name, .type]'` |
| The secret `KIRO_CLI_VERSION_TOKEN` in that environment        | the token below                             | `gh secret list --env kiro-cli-version -R nikovirtala/kiro-remote`                                                                                                                                                                                    |
| Auto-merge allowed, and rebase merging                         | repository Settings, General, Pull Requests | `gh api repos/nikovirtala/kiro-remote --jq '{allow_auto_merge, allow_rebase_merge}'`                                                                                                                                                                  |
| The ruleset `main`: requires `ci`, no bypass                   | repository Settings, Rules                  | `gh api repos/nikovirtala/kiro-remote/rulesets/30705312 --jq '.rules[].type'`                                                                                                                                                                         |

The token is a fine-grained personal access token and not `GITHUB_TOKEN`, because checks on a pull request that `GITHUB_TOKEN` opens wait for a person's approval, and checks from a `workflow_dispatch` run do not satisfy a required check of a ruleset ([GitHub's token](https://docs.github.com/en/actions/concepts/security/github_token), [required checks](https://docs.github.com/en/enterprise-cloud@latest/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks)). It is for `nikovirtala/kiro-remote` only, with Contents and Pull requests read and write, and it is not the token of the deployment records. Only the branch `main` may use the environment, so no pull request's workflow can read the secret, and no other job or step gets it. The token acts as its owner and expires. The environment does nothing once the token is out: whoever holds it can push a branch whose scripts or tests make `ci` green, turn on auto-merge, and `main` deploys that commit. What limits it is that it reaches this repository only, that it cannot add or change the workflow files under `.github/workflows` themselves (it has no Workflows permission, which [GitHub requires for workflow files](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/choosing-permissions-for-a-github-app)), and that it expires. It can change the scripts those workflows run: `scripts/kiro-cli-token-check.mjs` and `scripts/kiro-cli-pr.mjs` in the job that has the secret, and everything the deploy pipeline runs.

#### Replacing the token

This is the one place that says how. Do it when the run says that `KIRO_CLI_VERSION_TOKEN` is missing, refused or about to expire (the daily run warns 14 days before), and once at the start.

1. Open <https://github.com/settings/personal-access-tokens/new?name=kiro-remote+kiro-cli+version&description=Opens+the+daily+kiro-cli+version+pull+request+of+nikovirtala%2Fkiro-remote&target_name=nikovirtala&expires_in=366&contents=write&pull_requests=write>, which fills in the name, the owner, 366 days and the two permissions ([GitHub's URL parameters](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens#pre-filling-fine-grained-personal-access-token-details-using-url-parameters)), choose the repository, and check every field against this list: **Token name** `kiro-remote kiro-cli version`; **Expiration** the longest allowed (a custom date up to a year ahead; note it in your calendar); **Resource owner** `nikovirtala`; **Repository access** Only select repositories, then `nikovirtala/kiro-remote`; under **Repository permissions** set **Contents** to Read and write and **Pull requests** to Read and write (Metadata is read-only and added by GitHub), and leave every other permission at No access. Generate the token and copy it.
2. Store it. The command asks for the value, so that it never lands in the shell's history:

   ```sh
   gh secret set KIRO_CLI_VERSION_TOKEN --env kiro-cli-version -R nikovirtala/kiro-remote
   ```

   It prompts `? Paste your secret:`, and after the paste prints `✓ Set Actions secret KIRO_CLI_VERSION_TOKEN for nikovirtala/kiro-remote`.

3. Read it back:

   ```sh
   gh secret list --env kiro-cli-version -R nikovirtala/kiro-remote
   ```

   It shows `KIRO_CLI_VERSION_TOKEN` with the time it was updated. An environment with no secret prints `no secrets found`.

4. Start the workflow and watch the run it starts. `gh run list` right after `gh workflow run` can still show the run before, so this takes the latest id first and waits up to a minute for another one:

   ```sh
   R=nikovirtala/kiro-remote
   before="$(gh run list --workflow kiro-cli-version.yml -R "$R" --limit 1 --json databaseId --jq '.[0].databaseId // 0')"
   gh workflow run kiro-cli-version.yml -R "$R"
   id="$before"
   for i in {1..30}; do
     sleep 2
     id="$(gh run list --workflow kiro-cli-version.yml -R "$R" --limit 1 --json databaseId --jq '.[0].databaseId // 0')"
     [ "$id" != "$before" ] && break
   done
   if [ "$id" = "$before" ]; then
     echo "No new run of kiro-cli-version.yml appeared within a minute: not watching run $before."
   else
     gh run watch "$id" --exit-status -R "$R"
   fi
   ```

   `gh workflow run` prints `✓ Created workflow_dispatch event for kiro-cli-version.yml at main`. `gh run watch` ends with both jobs green and exits 0. If the minute passes, the block says so and watches nothing: look at `gh run list --workflow kiro-cli-version.yml -R nikovirtala/kiro-remote` before trying again.

   The step `Check that the token works` says `The token in KIRO_CLI_VERSION_TOKEN reads nikovirtala/kiro-remote. It expires <date>, in <n> days.` Then delete the old token at <https://github.com/settings/personal-access-tokens>.

#### When the schedule stops

GitHub disables the scheduled workflows of a public repository when no repository activity has occurred in 60 days ([events that trigger workflows](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule); GitHub does not say what counts as activity). Read it, and turn it on again:

```sh
gh workflow list --all -R nikovirtala/kiro-remote        # kiro-cli version   disabled_inactivity
gh workflow enable kiro-cli-version.yml -R nikovirtala/kiro-remote
```

GitHub's documentation does not say what counts as activity, so do not rely on the daily runs, or on the merges they make, to keep the schedule on. The merge of a new version is a commit to `main`, and a month without a new version is normal.

**Going back.** Revert the pull request, or merge one with `echo X > packages/bridge/kiro-cli.version`. The workflow never proposes again a version that the file on `main` has held, so the reverted version stays out, and it never goes to an older version than ours. A person can still move to a reverted version by hand, with a pull request that sets the line (`echo X > packages/bridge/kiro-cli.version`).

## The failure alarm

`ci` starts the engine with a dummy key and cannot run a real turn ([the kiro-cli version](#the-kiro-cli-version)), and [the daily workflow](#the-daily-move) merges a new minor or patch version when `ci` is green. A version that starts and then breaks real turns is therefore found by a real session. One CloudWatch alarm in `KiroRemoteStack` turns that into one email.

**What the mail means.** At least 2 failures, launches and turns added together (`CloudLaunchFailed` + `CloudTurnFailed`, namespace `KiroRemote`, dimension `service=kiro-remote-bridge`), within one hour. The alarm's description is the text of the mail, and it names the kiro-cli version that is deployed (`Deployed kiro-cli version: x.y.z.`), taken from [`packages/bridge/kiro-cli.version`](../packages/bridge/kiro-cli.version) when the stack is synthesized. A deploy or a rollback therefore changes the text with the version. The mail comes once when the alarm goes to `ALARM`, and not again until it has been `OK` in between. There is no mail for `OK` or for missing data.

| Setting      | Value                                                                                                                                                                | Why                                                                                                                                                                                                 |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Metric       | `launches + turns`, each the `Sum` per hour                                                                                                                          | A time with no failure has no data point, and metric math counts a missing value as 0 ([the function table](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/using-metric-math.html)) |
| Threshold    | at least 2                                                                                                                                                           | One failed turn alone sends no mail. A version that breaks every turn sends one after its second failure                                                                                            |
| Period       | 1 hour, 1 period, evaluated every minute over the last hour ([sliding window](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/alarm-evaluation.html)) | Two failures that are 59 minutes apart count, whatever the clock says                                                                                                                               |
| Missing data | not breaching                                                                                                                                                        | A quiet hour is not a failure                                                                                                                                                                       |
| Action       | the topic `kiro-remote-deployment`, on `ALARM` only                                                                                                                  | The pipeline's topic has the owner's confirmed email subscription                                                                                                                                   |

Over the 47 days from 13 November to 29 December 2026 the service launched 259 sessions and ended about 600 turns. 21 of them failed (9 launches, 12 turns), and the rule would have sent 3 mails: one for 7 launches that Kiro's limit of 10 active sessions refused, one for 2 more of the same, and one for 3 turns that failed with `session/load timed out` within two minutes.

**What to look at first.** The mail says which version runs. Then read why the launches and turns failed, in the log groups of the bridge consumer and catch-up functions (`/aws/lambda/KiroRemoteStack-KiroRemoteBridgeConsumerFn...` and `...CatchUpFn...`), as a Logs Insights query, which shows the error text:

```text
filter message in ["cloud_launch_failed", "cloud_turn_failed", "turn_not_sent"]
| stats count(*) by message, substr(error, 0, 60)
```

- _Not the version:_ `You've reached the maximum number of active sessions` (Kiro's limit of 10, issue 1ybh4b5e), `monthly usage limit`, no key for the login, `Session '...' not found` for a session deleted meanwhile, and a Kiro that is down (its own status page). Nothing to revert.
- _Perhaps the version:_ the same error on every session since a deploy, `session/load timed out`, a connection lost, `turn did not finish`, a protocol error. Compare the first failure's time with the deploy of the version (`./scripts/pipeline.sh status`, or the GitHub deployments of the repository).

**How to go back.** Revert the commit on `main` that moved `packages/bridge/kiro-cli.version` (one line) and merge the revert like any pull request: `ci` builds the image, the pipeline deploys it, and the alarm's description names the old version again. The daily workflow does not propose a version that `main` has held and left, so it does not move forward again by itself; it proposes the next one.

**Why nothing rolls back.** The alarm is not a rollback trigger (`rollback_triggers` in `deploy.toml` stays empty) and freezes nothing. An outage of Kiro, its limit of 10 sessions and a monthly usage limit raise the same two metrics as a version that breaks turns, so an automatic rollback would change nothing in those cases and could hide the cause. A person reads the version in the mail and decides ([the decision](adr/decisions/swnfpgv2-move-the-kiro-cli-version-with-a-scheduled-workflow-that.md)). Failures that say nothing about the version are counted too, and some mails will be about them.

**Where it is told.** `KiroRemoteStack` is given the ARN of the pipeline's topic when a run of the pipeline deploys it (`bin/app.ts` derives it from `NOTIFY_TOPIC_NAME` in `packages/pipeline/src/names.ts`, the name `deploy.toml` holds under `[notify]`, and the account of the deploy). A deploy by hand with `scripts/deploy.sh`, or by someone who has no pipeline, has the alarm without an action: the construct takes the ARN as the optional property `failureAlarmTopicArn`. The topic's policy must let CloudWatch alarms of the account publish. `enforceSSL` gives the topic a policy of one Deny, which replaces the default one, so the pipeline stack adds the statement `AllowAlarmsOfThisAccount` (`cloudwatch.amazonaws.com`, `sns:Publish`, this account, and the alarm names `kiro-remote-deploy-pipeline-build-failed` and `KiroRemoteStack-*`). The pipeline stack is deployed by hand ([deploy it again](#deploy-the-pipeline-stack-again)), and the topic is not encrypted with a key.

The smoke check `failure-alarm` shows what a deploy leaves: the alarm exists, its actions are enabled, it tells the topic, its description names the version of the deployed commit, and its state (INFO). It reads the alarm with `cloudwatch:DescribeAlarms`, which the smoke role has once the pipeline stack is deployed. Before that the check reports INFO, and not FAIL, so that a merge before the hand deploy does not roll back and freeze the pipeline.

## Bootstrap (once) `needs-niko`

**1. Create the connection and finish its handshake.** CloudFormation can only create a connection `PENDING`; the handshake is a click in the console.

```sh
aws codeconnections create-connection --region eu-north-1 --provider-type GitHub \
  --connection-name kiro-remote-github --query ConnectionArn --output text
```

Developer Tools → Settings → Connections → `kiro-remote-github` → **Update pending connection** → install or select the AWS Connector for GitHub app for `nikovirtala/kiro-remote` only → Connect. The status must read **Available**.

**2. The settings,** as above: `./scripts/pipeline.sh settings`.

**3. The GitHub token** for the deployment records: a fine-grained personal access token for `nikovirtala/kiro-remote` only, with the repository permission **Deployments: Read and write** and nothing else.

```sh
aws secretsmanager create-secret --region eu-north-1 --name kiro-remote/deployment/github-token \
  --secret-string '<the token>'
```

Without it the pipeline deploys as usual and records no GitHub deployment, and its log says so.

**4. Check the roles before they exist** (read-only): `./scripts/pipeline.sh simulate`. Expected: `OK: 122 policy decisions and 28 trust decisions match`.

**5. Deploy the pipeline stack.** It checks the connection is `AVAILABLE` and the settings are in SSM first.

```sh
./scripts/pipeline.sh bootstrap --connection-arn arn:aws:codeconnections:eu-north-1:827333031966:connection/<id> \
  --alarm-email <you@example.com>
```

Confirm the topic's email subscription from the mail it sends. Then the roles as deployed: `./scripts/pipeline.sh simulate --deployed`.

**6. The first run.** Merging starts it; if the pipeline was deployed after the merge, press **Release change** on `kiro-remote-deploy`. Read it in the log group `/aws/codebuild/kiro-remote-deploy-run`: the freeze check, `mise install`, `pnpm check`, the settings and preflight, the synth, `rollback triggers ...: none`, the deploy (every function's configuration changes once, for the provenance), the smoke checks, `no deployment task was pending`, `DONE: <commit> is the last good commit`. The GitHub deployment shows as active on the repository page.

What only this first run can show: the connection clones with history; `mise.run` installs Node 26 on the ARM image; Docker builds the arm64 bridge image; the bootstrap roles accept the deploy role's session; the runner can assume each role.

**7. Prove the rollback and the freeze once.** Push a commit to a branch that makes one smoke check fail on purpose, for example in `packages/pipeline/src/smoke/checks.ts`:

```ts
add("stack", "a drill: this check fails on purpose", "FAIL", "remove me");
```

Merge it. The run deploys it, the smoke stage fails on `FAIL stack a drill`, the run sets the freeze flag, deploys the last good commit again (`rolled back: the last good commit <sha> is deployed again`), notifies the topic, and ends `rolled-back`. The GitHub deployment of the drill commit shows **failure**, the one before stays **active**. `./scripts/pipeline.sh status` says `PIPELINE FROZEN` with the reason. Revert the drill commit and merge: that run stops at the flag (`PIPELINE FROZEN: nothing was deployed`). Then:

```sh
./scripts/pipeline.sh unfreeze
```

and press **Release change** (or merge anything): the revert deploys, and its smoke checks pass.

### Deploy the pipeline stack again

A change to the pipeline stack (its roles, the topic's policy) is deployed by hand, with the same command as the first time, and a person runs it from `main`:

```sh
./scripts/pipeline.sh bootstrap --connection-arn arn:aws:codeconnections:eu-north-1:<account>:connection/<id>
```

The stack's email subscription follows the address it is given, and a deploy without one removes the confirmed subscription. So `bootstrap` never starts without knowing the address. Without `--alarm-email` it reads the email subscription of the deployed topic itself, with the profile it has resolved, keeps it and says so (`keeping the email subscription of the topic ...`); a subscription that is still `PendingConfirmation` is kept too. It stops before deploying when that read fails, when `--alarm-email` is empty or not an address, or when the topic has more than one email subscription. With no topic or no subscription yet (the first deploy) it goes on without an address. An `--alarm-email` that differs from the subscribed address is a change: it says `CHANGING the email subscription ...` and goes on, and the new address gets a mail to confirm. `packages/pipeline/src/pipeline-script.test.ts` runs these cases against the script.

## Freeze and unfreeze

```sh
./scripts/pipeline.sh status                  # frozen or not, the last good commit, the last runs, the tasks
./scripts/pipeline.sh freeze "why"            # stop merges from deploying
./scripts/pipeline.sh unfreeze                # clear it, after you fixed what froze it
./scripts/pipeline.sh dry-run                 # what a run would do now: the flag, the settings, the pending tasks
```

A frozen run fails at once and does not notify again. The alarm `kiro-remote-deploy-pipeline-build-failed` is meant to publish to the same topic when a build fails without having told you (an install that failed, an expired connection). Until the topic's policy allowed alarms to publish ([the failure alarm](#the-failure-alarm)) it could not: it went to `ALARM` on 25 December 2026 and CloudWatch's action failed with `CloudWatch Alarms is not authorized to perform: SNS:Publish`, so no mail was sent. It publishes once the pipeline stack has been deployed by hand with that policy.

## Deployment tasks

How to write one is in [tasks/README.md](../tasks/README.md). By hand:

```sh
./scripts/pipeline.sh tasks                     # pending or done
./scripts/pipeline.sh dry-run <id>              # one task's dry run, with your credentials
./scripts/pipeline.sh run <id>                  # dry run first, then the run, recorded in the ledger
./scripts/pipeline.sh forget <id>               # back to pending (after a destroy and redeploy of the service)
```

## Smoke checks

`packages/pipeline/src/smoke/checks.ts`, from this repository's [deploy guide](deploy.md) and README: the stacks are healthy; the named outputs exist; the managed-login domain has its shape and the facade client its branding; `/openapi.json` is the OpenAPI 3.1 contract, the OAuth metadata is served, the connect page refuses a visit without a sign-in, and `/v1/sessions` and `/mcp` refuse a call without a token; every function is on Node 26 (or the bridge image with `TZ=UTC`), with active tracing and Powertools; no function holds a Kiro API key as a plain variable; every function carries the deployed commit; the bridge consumer and catch-up functions name the command queue they start a queued prompt through ([the prompt queue](deploy.md#why-a-queued-prompt-is-stored-not-sent-on)); the API function names the GitHub queue it asks to read an awaited pull request (with the GitHub wake deployed); the GitHub dead-letter queue's depth (INFO); and [the GitHub sweep](github.md#the-sweep): its schedule exists, is enabled, runs at a fixed rate and targets the sweep function, and the function ran within two intervals (an invocation count, read from CloudWatch). On a deploy that has not had its first scheduled run yet that last one is INFO (the function changed within two intervals), never FAIL. And [the failure alarm](#the-failure-alarm): it exists, its actions are enabled, it tells the pipeline's topic, and its description names the kiro-cli version of the deployed commit (INFO, not FAIL, while the smoke role cannot read alarms yet).

```sh
node packages/pipeline/scripts/smoke.ts --dry-run    # every check's calls, none made
node packages/pipeline/scripts/smoke.ts              # the checks, with your read-only credentials
```

## Deploy by hand when the pipeline is broken

`scripts/deploy.sh` is unchanged and is the break-glass path: it reads `deploy.env`, refuses without the same required settings, and deploys with your credentials. A deploy by hand does not move the last good commit, so a rollback after it goes to the previous pipeline-approved commit, and it stamps no provenance. Freeze the pipeline first (`./scripts/pipeline.sh freeze "deploying by hand"`) so a merge does not deploy over you, and unfreeze when you are done.

If the pipeline itself is the problem (a bad build spec, a lost connection), fix it and run `./scripts/pipeline.sh bootstrap` again ([how it treats the email subscription](#deploy-the-pipeline-stack-again)): a plain `cdk deploy` of the pipeline stack, safe to repeat. The ledger table, the log group and the freeze flag survive it.

## The roles

| Role                                        | Trusts                | May                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------- | --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kiro-remote-deployment-runner` (the build) | the CodeBuild service | read the settings and the freeze flag, set the flag (not delete it), read and write the ledger (not delete), publish to the topic, read the GitHub token, `sts:AssumeRole` the work roles. No CloudFormation, Lambda, S3, KMS or other secret                                                                                                                                                                                                         |
| `kiro-remote-deployment-deploy`             | the runner            | assume the four CDK bootstrap roles of `eu-north-1`, describe the two stacks and kiro-remote's secrets (the preflight)                                                                                                                                                                                                                                                                                                                                |
| `kiro-remote-deployment-smoke`              | the runner            | describe the stacks, read the functions' configuration, describe the branding and the secrets, count a queue, describe the service's schedules and their targets, read one function-level count from CloudWatch (`GetMetricStatistics`, which has no resource-level permission), describe alarms (`DescribeAlarms`: state, actions and description, never set or change one). No table item, object, log line, secret value, user, message or key use |
| `kiro-remote-deployment-task-<name>`        | the runner            | one task's names (`packages/pipeline/src/task-roles.ts`). `kiro-remote-deployment-task-index-sweep`: scan `GSI1` and update items of the service table, and nothing else                                                                                                                                                                                                                                                                              |

`./scripts/pipeline.sh simulate` evaluates every role with IAM's own engine (`iam simulate-custom-policy`, read-only) on the synthesized template, with a refusal beside every grant. The simulator does not evaluate trust policies, so trust is decided by `trustAllows` in the same script, for the two shapes the stack emits, and `--deployed` compares it with the deployed roles.
