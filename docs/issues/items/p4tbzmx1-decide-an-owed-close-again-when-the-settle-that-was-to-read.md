# Decide an owed close again when the settle that was to read it never gets a turn id, or when its harvest message cannot be sent

## Goal
An owed close (`closeAfterQueue`) is not lost when the settle clears the flag and then fails to send the harvest message that asks for the decision, and is not left unread by the settle of a failed launch.

## Notes
Found in task 1.5 (`zyttczxc`). `TurnSettler.settled` clears the flag with `oweClose(false)` and then sends the harvest in a block that logs `settle_hook_failed` and goes on, so a failed send leaves a session that nothing closes until another turn ends (it existed for queued prompts; 1.5 owes more closes this way). The settle of a failed launch has no turn id and never reads the flag; no close meets a session that is still provisioning today, so that part is not reachable now.

A third way to leave the flag unread: an owed close waits for the queue, and a queued prompt that fails without a turn (`not_sent`, `session_deleted`, `session_failed`, `session_busy`; `failQueuedPrompt` in `packages/core/src/service/queue.ts`) has no turn to settle, so no settle reads `closeAfterQueue` once that prompt was the last one in the queue. The close stays owed with an empty queue until some other turn ends.

## Done when
- A failed send of the decision leaves the flag set, or is retried
- A queued prompt that fails without a turn and leaves the queue empty makes the owed close be decided
- A test for each
