# Run the kiro-cli version the repository says, and prove the new engine in CI

## Goal
Make the kiro-cli version of the bridge image one line of the repository (packages/bridge/kiro-cli.version), move it to 3.14.0, and prove with a CI job that the engine of a version starts and answers the way the bridge needs before the merge deploys it. Until now the version was a deploy setting in SSM that nobody moved: the repository said 3.8.0 since 1 December and the deployed service reports 3.1.0.

## Notes
Engine comparison of 3.14.0 against 3.8.0, the decisions and the evidence are in the pull request. The decision is proposed as ADR 4ja9xrct. The setting KIRO_CLI_VERSION stays in deploy.toml (optional, unchecked) until this change is the pipeline's last good commit, because a rollback deploys an older commit with this deploy.toml's settings and that commit's app requires the context key (docs/pipeline.md, The kiro-cli version).

## Done when
- packages/bridge/kiro-cli.version holds 3.14.0, and the CDK app, scripts/deploy.sh, the Dockerfile's build and CI read it from there.
- An empty, missing or malformed file fails the synth with a message that names the file; a leftover KIRO_CLI_VERSION in the environment, deploy.env or SSM does not win over the file, and does not stop the first deploy or a rollback.
- Job engine of CI builds the bridge image for linux/arm64 on an arm runner and runs scripts/engine-smoke.sh as the image's user and as a non-root user; it runs when the image's inputs changed and on main, and ci requires it.
- The docs say what is true now, and the pull request's checks are green on its last commit.
