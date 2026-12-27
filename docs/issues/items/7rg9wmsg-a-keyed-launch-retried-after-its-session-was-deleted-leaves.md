# A keyed launch retried after its session was deleted leaves its first prompt delivered for ever

## Goal
The retry of a launch whose first run died, after its session was deleted or marked as being deleted, ends the first turn's prompt visibly, and answers what became of the session.

## Notes
Found in the review of task 1.4 (`9gb0zaa7`). A launch with an idempotency key keeps its ids on the key. When its first run dies after it wrote the session's row and before it stored the first prompt, the session can be deleted (a caller's delete, which now marks it, fails its open prompts and sends the command) before the retry comes. The retry finds the row (`earlier`), stores the first prompt as `delivered` (`putQueuedPrompt` with `claimed: true`), and returns without sending the launch command because the row is no longer `provisioning`; or, when the session is only marked, sends a launch that comes after the delete in the group. Either way nothing fails that prompt, which the delete failed before it existed: the prompt is `delivered` until its row expires, and a task on it never ends. `launchSession` does not go through `loadOwnedForChange`, because it makes a session, and `ACCEPTED_WHEN_DELETING` in `packages/core/src/service/deleting.ts` says so. A fix: when `earlier` is deleted or marked, fail the prompt with `session_deleted` (or do not store it) and answer what `sendPrompt` answers for its own prompt in a deleted session.

## Done when
- The retry of a launch whose session was deleted or marked after its first run leaves no prompt `delivered`: it is failed with `session_deleted`, visibly
- A test for both, a deleted session and a marked one
