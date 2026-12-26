# 2.3 Send a lost delete again from the reconcile

## Goal
The scheduled reconcile finds a session whose delete was lost and sends it again.

## Notes
DL-21. Design sections 5.1, "A lost command", and 5.5. `reconcileAll` in `packages/bridge/src/lambda-consumer.ts` and its scan in `packages/core/src/repo/repository.ts`, which takes only idle sessions today. A metric for each delete sent again.

## Done when
- A marked session of any status whose mark is older than 25 hours gets its delete, also beyond the limit of 200 idle ones; one of 24 hours does not
- The command that is sent again gets one attempt and closes the record if that fails
- The scan reads no more than today
