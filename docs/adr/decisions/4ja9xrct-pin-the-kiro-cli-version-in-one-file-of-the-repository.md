# Pin the kiro-cli version in one file of the repository

## Context
The bridge image installs a given version of kiro-cli and runs the engine it unpacks, whose launch command, environment and ACP methods are an internal, unversioned interface. The version was a deploy setting (KIRO_CLI_VERSION in deploy.env, copied to SSM by the pipeline's settings command). Nobody moved it: on 1 December the repository's example said 3.8.0 (commit 2ab6d3d, which checked the engine of that version), while the parameter in SSM, last written on 22 November, held 3.1.0, and the deployed service reported 3.1.0. A merge changed neither, and no check compared the engine of a version with what the bridge needs before that version was deployed.

## Decision
The version is one line of packages/bridge/kiro-cli.version, next to the Dockerfile that installs it. The CDK app, scripts/deploy.sh (through scripts/kiro-cli-version.sh), the engine smoke and CI read that file; a script can rewrite it without parsing code, and nothing else in the repository repeats it as a value that must be moved along. An empty, missing or malformed file fails the synth. The setting KIRO_CLI_VERSION, the context key kiroCliVersion and a KIRO_CLI_VERSION variable have no effect on what is built. A pull request moves the version; job engine of CI builds the bridge image for linux/arm64 from it and starts the engine in the image with a dummy key (scripts/engine-smoke.sh), and runs when something that goes into the image changed and on main; ci requires it. The merge deploys it, and a rollback deploys the old version with the old commit, since the last good commit carries its own file. The old setting stays in deploy.toml, optional and unchecked, until the commit that moved the version is the last good one, because a rollback deploys an older commit with the settings of this deploy.toml and that commit's app requires the context key.

## Scope
packages/bridge/kiro-cli.version, packages/bridge/Dockerfile.lambda, packages/cdk/bin/app.ts and packages/cdk/src/kiro-cli-version.ts, scripts/deploy.sh, scripts/engine-smoke.sh, scripts/kiro-cli-version.sh, deploy.toml and the engine job of .github/workflows/ci.yml.

## Consequences
- What runs in production is what the repository says, and moving it is a reviewed change that CI tests before the merge. Rolling back a commit rolls the version back with it.
- CI depends on Kiro's servers (the install script and the package) for pull requests that touch the image, and for every push to main. A pull request that does not touch the image does not.
- A daily check can open a pull request that rewrites the one line, and CI decides whether the new engine starts and answers.
- The smoke check that the deployed image is of the pinned version is not possible with the read-only smoke role (it cannot read the image or the template), so CI proves it before the merge instead.
- Until the entry is removed, deploy.toml names a setting that nothing reads, and a person must not run pipeline.sh settings with the line removed from deploy.env.
- The alternative of a build argument with a default in the Dockerfile was not taken: the CDK app and CI would each need to repeat or override it.
