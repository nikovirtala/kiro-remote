Architecture decisions in this repository are managed by adr: if your agent doesn't load skills, read .kiro/skills/adr/SKILL.md before changing architecture, and follow it.

A proposed decision is accepted by a person, on the pull request's own branch and before the merge: `pnpm exec adr accept <id>`, which commits by itself, then `git push`. An agent never accepts one (`adr accept` refuses when `ARK_AGENT` is set), and a review that finds a proposed decision gives its reader these two commands.

Issues in this repository are tracked with issues: if your agent doesn't load skills, read .kiro/skills/issues/SKILL.md before starting, continuing or finishing work, and follow it.

Before you change the sessions view (`packages/mcp/src/view/` or `packages/mcp/src/mcp-apps.ts`), read `.kiro/skills/kiro-remote-design/SKILL.md` for how it looks and behaves, and follow it.

Before you add or change a screen, row, control or button there, read `.kiro/skills/kiro-remote-view-component/SKILL.md` and follow it.

## A pull request is done when `ci` is green

GitHub checks every pull request on its own ([`ci.yml`](.github/workflows/ci.yml); [what runs where](docs/testing.md#what-runs-where)): lint, build and verify always, and every unit test, the browser tests and the emulator suites unless the pull request changes only documents and records (`scripts/suites-needed.sh` lists them; a file it does not list is tested). A pull request is done when its `ci` check is green **on its last commit**, and the ruleset `main` requires `ci` to merge into `main`. After a push, wait for the checks (`gh run list --branch <branch>`, `gh run watch <id>`), read a failure with `gh run view <id> --log-failed`, repair it and push again. You need not run the browser and emulator suites on your own machine first; run the unit tests and `pnpm check` for a quick answer. Never make a failing check pass by retrying a test or skipping it: a flaky test is a race to repair, and a fault of the product is an issue.

There is one way out for a known fault of the product. When an open issue already names the failing test, you may run the failed jobs again once (`gh run rerun <id> --failed`), and you name that issue in the pull request. If the test fails again, or no open issue names it, the pull request is not done, and you say so in it. A branch that conflicts with its base gets no run at all ([what is tested](docs/testing.md#what-runs-where)), so rebase it at once instead of waiting for `ci`.

**A new button on the card** (`packages/mcp/src/view`) needs a row in `TABLE` of `packages/mcp/test/browser/every-button.test.ts` (what it writes, and what a second press may do) and a state of that test that shows it. The test fails for a button that is in no row, and for a row, an offer or a new place in the code that makes a button that no state shows; it cannot see a button that an existing place draws in a new case, so add the state yourself ([the test](docs/testing.md#the-session-view-turned-on)).

## Generic skills

These skills are read where they live, in [nikovirtala/skills](https://github.com/nikovirtala/skills), not copied here. Read the skill's `SKILL.md` before the work it covers, and follow it.

| Skill                        | Path in nikovirtala/skills              | Use when                                                                                |
| ---------------------------- | --------------------------------------- | --------------------------------------------------------------------------------------- |
| design-docs                  | `design-docs/SKILL.md`                  | Designing a change: a problem whose solution isn't obvious                              |
| plan-work                    | `plan-work/SKILL.md`                    | Turning a design into phases and tasks, recorded as issues                              |
| documentation                | `documentation/SKILL.md`                | Writing or reviewing pages under `docs/`                                                |
| coding-agent-feature-prompts | `coding-agent-feature-prompts/SKILL.md` | Choosing the next feature and writing the prompt for a coding agent                     |
| design-agent-prompts         | `design-agent-prompts/SKILL.md`         | Choosing the next piece of design work and writing the prompt for a design agent        |
| code-review                  | `code-review/SKILL.md`                  | Reviewing a pull request, or before saying that a coding agent's work is ready to merge |

**Every review of a pull request ends in a file** in [`docs/reviews/`](docs/reviews/README.md), `<date>-pr-<number>.md`, in the form the skill's `code-review/references/review-file.md` describes. The skill writes it only where that folder exists, so do not delete it. The reviewer commits the file alone to the pull request's branch and waits for `ci` on that commit. A file in `docs/reviews/` is a document: a pull request that changes nothing else skips the test suites ([documents and records](docs/testing.md#documents-and-records)). The pull request is tested as a whole, so one that also changes code still runs them.

## Deploying kiro-remote: the pipeline, deployment tasks and `needs-niko`

Every merge to `main` deploys `KiroRemoteDnsStack` and `KiroRemoteStack` through the deploy pipeline ([runbook](docs/pipeline.md)), built on [`@nikovirtala/deployment`](https://github.com/nikovirtala/ark/tree/main/packages/deployment): it runs `pnpm check`, deploys, runs the smoke checks and the pending deployment tasks, and on a failure rolls back and freezes itself. `deploy.toml` names everything the run uses. The pipeline itself (`KiroRemotePipelineStack`, `packages/pipeline`) is its own CDK app, deployed by hand once.

**You never deploy.** Your AWS access is read-only, and `scripts/deploy.sh` is Niko's break-glass path. You do not run `./scripts/pipeline.sh bootstrap`, `settings`, `unfreeze`, `run` or `forget` either: `deploy` refuses `run`, `unfreeze`, `forget` and `settings` when `ARK_AGENT` is set. You may read: `./scripts/pipeline.sh status`, `tasks` and `dry-run`, and `node packages/pipeline/scripts/smoke.ts --dry-run`.

**A pull request ends with smoke checks and deployment tasks, not a runbook of commands to run by hand,** wherever the step can be automated:

- **What every deploy should show is a check** in `packages/pipeline/src/smoke/checks.ts` (PASS, FAIL, INFO or SKIP). A check for a new task reports `SKIP` only when the task's output is missing from the stack, and the task's marker output goes in `[smoke] markers` in `deploy.toml`: a SKIP for a task that is in the deployed commit fails the run. A scheduled job that has not run yet on its first deploy is INFO, never FAIL (`changedWithin` from the package). A new AWS call in a check needs its action in the smoke role (`smokeStatements` in `packages/pipeline/src/pipeline-stack.ts`); `checks.test.ts` fails until it is there. Smoke runs as a read-only role that cannot read session data (no table item, no object, no log line, no secret value, no user): do not give it a way to.
- **A one-off step is a deployment task**, a file in `tasks/` ([the protocol](tasks/README.md)). It runs once, after the smoke checks pass, as a role it declares, defined in `packages/pipeline/src/task-roles.ts` with its cases (a refusal beside every grant) in `packages/pipeline/scripts/simulate-pipeline-policy.ts`. A failed task freezes the pipeline and is not rolled back. Its summary holds counts and names, never data.
- **A step only a person can do stays a step** (the CodeConnections handshake, a secret whose value only Niko has, the GitHub App's settings, the Kiro API key, connecting an MCP client, clearing the freeze flag). The pull request gets the label `needs-niko` and lists the step under "After deploy". Nothing else goes there.
- **A new deploy setting** goes in `deploy.env.example`, `scripts/deploy.sh` (an `add_opt` line) and `[[settings.keys]]` in `deploy.toml`, and the pull request says Niko must run `./scripts/pipeline.sh settings` (`needs-niko`). A setting whose absence would delete something on deploy is REQUIRED in `deploy.toml`, with that effect; `packages/pipeline/src/config.test.ts` checks that `deploy.sh` and the schema name the same keys.
- **The kiro-cli version of the bridge image is not a setting.** It is the one line of `packages/bridge/kiro-cli.version`, and a scheduled workflow moves it: once a day it opens a pull request for a newer stable version and turns on auto-merge, which merges on a green `ci` (job `engine check`) for a minor or patch version, while a major version waits for a person ([the runbook](docs/pipeline.md#the-kiro-cli-version), [by hand](docs/testing.md#moving-the-version)). You do not move it yourself unless asked. The workflow's token is a secret that only a person sets or replaces (`needs-niko`, [how](docs/pipeline.md#replacing-the-token)).
- **A change to the pipeline's roles** runs `./scripts/pipeline.sh simulate` (IAM's policy simulator, read-only) and puts its last line in the pull request.

What checks and tasks print stays in the build's CloudWatch log group (`/aws/codebuild/kiro-remote-deploy-run`). The ledger, the freeze flag, the notifications and the GitHub deployment descriptions hold ids, counts and names only.

The delivery board in `docs/delivery/` is built from the issues and the pull requests when someone looks, and its data is never committed. Agents run `node docs/delivery/build-board.mjs --repo nikovirtala/kiro-remote`, which prints where the plans stand and any warnings (`--repo` is needed where `origin` is not a github.com URL, as in agent sandboxes). `pnpm board` serves the page for people and doesn't stop (`/index.html?plan=<name>`). Plans are in `docs/plan/`, designs in `docs/design/`.
