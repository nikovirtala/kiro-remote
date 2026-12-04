# 3.2 Remove the facade routes, Lambdas and KMS key from the stack

## Goal
Delete the `/oauth/*` routes, the callback and token Lambdas, the KMS key, `CIMD_ALLOWED_HOSTS` and their nag suppressions from the CDK app.

## Notes
NCO-12: this is a separate release from the cutover. Files: `packages/cdk/src/construct.ts`, `lambda/entry.ts`, `nag.ts` and tests, the smoke checks and `packages/pipeline/src/pipeline-stack.ts` where they name the facade. A KMS key is scheduled for deletion, not removed at once.

## Done when
- `construct.test.ts` shows no KMS key, callback Lambda, token Lambda or `/oauth/*` route.
- Smoke checks no longer mention the facade; `checks.test.ts` passes.
- `./scripts/pipeline.sh simulate` last line in the pull request if a role changed.
- `pnpm check` passes.
