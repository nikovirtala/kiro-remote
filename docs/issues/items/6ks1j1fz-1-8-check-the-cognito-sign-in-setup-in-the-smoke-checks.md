# 1.8 Check the Cognito sign-in setup in the smoke checks

## Goal
The smoke checks report DCR status, the CIMD policies, the number of DCR clients, the last cleanup run and which authorization server the protected-resource metadata names.

## Notes
NCO-11; `AGENTS.md` pipeline rules. Files: `packages/pipeline/src/smoke/checks.ts` and `checks.test.ts`, `smokeStatements` in `packages/pipeline/src/pipeline-stack.ts` (read-only actions only, for example `cognito-idp:DescribeUserPool`, `ListCIMDPolicies` and `ListUserPoolClients`), the cases in `packages/pipeline/scripts/simulate-pipeline-policy.ts`. The cleanup run on a first deploy is INFO (`changedWithin`). The check reads no session data.

## Done when
- `checks.test.ts` passes, including its IAM action test.
- `node packages/pipeline/scripts/smoke.ts --dry-run` transcript in the pull request.
- `./scripts/pipeline.sh simulate` last line in the pull request.
