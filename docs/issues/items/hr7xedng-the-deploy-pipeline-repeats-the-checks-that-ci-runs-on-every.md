# What the deploy pipeline checks, now that CI checks each pull request

## Goal
Decide what the deploy pipeline's step 3 checks before it deploys a commit on main, now that .github/workflows/ci.yml runs lint, build, verify and every test, the browser and emulator suites included, on every pull request and every push to main.

## Notes
**It repeats part of CI.** On a pull request, CI tests refs/pull/<n>/merge, the branch merged into main as main was at the time of the run. The pipeline runs `pnpm check` on the commit merged to main (docs/pipeline.md, step 3): the same lint, build, unit tests and verify, for several minutes of a CodeBuild run before every deploy.

**It does not run all of CI.** The pipeline runs neither the browser suites nor the emulator suites, because its `pnpm check` skips them as a person's machine does. So a commit on main is deployed without the suites that only CI runs.

**Two green pull requests can break together.** The ruleset `main` requires `ci` to merge, but not that a branch is up to date with main before it merges (kiro-remote wakes a session on a behind branch only with GITHUB_WAKE_ON_BEHIND=on). Pull requests A and B can each be green against an older main, both merge, and the commit on main that has both fails. The pipeline deploys it if the failure is in a suite its `pnpm check` skips, or does not run at all. CI on main then turns red after the deploy has started.

**Things to weigh:** the pipeline waits for CI's `ci` check on the commit it deploys, as a GitHub check of that sha, and refuses to deploy without it; requiring up-to-date branches, or a merge queue, so the commit on main is the one CI tested; or the pipeline running the browser and emulator suites too. A push to main that skipped a pull request, or a merge before a branch rule requires `ci`, is what the pipeline's own `pnpm check` still protects today.

## Done when
A decision, recorded as an ADR or in docs/pipeline.md, that says what the pipeline checks before a deploy, and how a commit on main that CI has not passed (two pull requests that break together, or a push without a pull request) is kept from being deployed or is knowingly allowed.
