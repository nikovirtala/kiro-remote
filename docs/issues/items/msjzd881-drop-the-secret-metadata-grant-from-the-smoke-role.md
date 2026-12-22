# drop the secret metadata grant from the smoke role

## Goal
The smoke role is granted exactly what the checks call again.

## Notes
The check that the single Kiro key secret exists is gone, and it was the only one that called secretsmanager:DescribeSecret. The grant in smokeStatements (packages/pipeline/src/pipeline-stack.ts) reads metadata only, so it does no harm. Removing it changes the pipeline stack, which a person deploys with pipeline.sh bootstrap, so it waits for the next change there.

## Done when
- smokeStatements has no secretsmanager action, and simulate-pipeline-policy.ts denies it.
