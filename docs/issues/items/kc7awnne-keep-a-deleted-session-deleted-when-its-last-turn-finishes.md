# Keep a deleted session deleted when its last turn finishes later

## Goal
A session that is deleted stays deleted, whatever finishes after it.

## Notes
`persistSessionStatus` in `packages/bridge/src/cloud-session.ts` writes the session's status through `patchSession`, which reads the latest version again and writes without looking at the status it replaces. A worker that ends its turn after the session was deleted therefore turns `deleted` back into `idle`. `finishTurn` in `packages/core/src/repo/repository.ts` writes without a condition too.

Two probes showed it: a catch-up round that had loaded the session before the delete and finished after it, and a followed turn whose session another worker deleted. Both sessions read `idle` afterwards. Such a session counts toward the limit again, and is offered to clients until the scheduled reconcile asks Kiro about it.

It is rare today, because a delete waits behind a turn that the consumer follows. Issue `jntc4zjb` removes that wait, so this comes first.

## Done when
- No write turns a `deleted` session into anything else, with a test for a late catch-up round and one for a late followed turn
- A turn that ended because its session was deleted keeps that reason (`session_deleted_externally` today) when its worker finishes later
