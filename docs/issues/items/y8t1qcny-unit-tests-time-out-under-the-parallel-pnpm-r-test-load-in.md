# Unit tests time out under the parallel pnpm -r test load in CI

## Goal
The `tests` job of `ci` fails on slow runners when packages run in parallel, though the tests pass alone in about 1 s.

## Notes
CI run 53059388944 (PR 123, 526da47): `packages/pipeline/src/smoke/checks.test.ts` "the role in the template is the one the checks were held to" (new `cdk.App()` and `Template.fromStack` under the default 5000 ms timeout), `packages/core/test/activity.test.ts` "gives six rows, nextCursor 47 and nothing more to read" (9.5 s) and `packages/core/test/delete-accepted.test.ts` "sends the command, then writes the mark, then fails the queued prompts, in this order" (8.9 s) timed out. The first abort stopped `pnpm recursive run` before the mcp unit tests finished. No code of those packages changed in PR 123; they pass locally.

## Done when
- The three tests pass in the `tests` job on runners loaded by `pnpm -r test`, by a timeout that fits a CDK synth or by less work, and not by a retry or a skip
