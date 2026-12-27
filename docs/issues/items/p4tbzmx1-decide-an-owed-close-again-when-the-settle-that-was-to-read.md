# Decide an owed close again when the settle that was to read it never gets a turn id, or when its harvest message cannot be sent

## Goal
An owed close (`closeAfterQueue`) is not lost when the settle clears the flag and then fails to send the harvest message that asks for the decision, and is not left unread by the settle of a failed launch.

## Notes
Found in task 1.5 (`zyttczxc`). `TurnSettler.settled` clears the flag with `oweClose(false)` and then sends the harvest in a block that logs `settle_hook_failed` and goes on, so a failed send leaves a session that nothing closes until another turn ends (it existed for queued prompts; 1.5 owes more closes this way). The settle of a failed launch has no turn id and never reads the flag; no close meets a session that is still provisioning today, so that part is not reachable now.

A third way to leave the flag unread: an owed close waits for the queue, and a queued prompt that fails without a turn (`not_sent`, `session_deleted`, `session_failed`, `session_busy`; `failQueuedPrompt` in `packages/core/src/service/queue.ts`) has no turn to settle, so no settle reads `closeAfterQueue` once that prompt was the last one in the queue. The close stays owed with an empty queue until some other turn ends.

Two more ways, found in task 1.4 (`9gb0zaa7`) and not fixed there:

- A clear of an owed close whose answer is lost, and that the SDK sends again, finds nothing owed. `Repository.takeOwedClose` is one UpdateItem that clears the flag and returns the item it wrote over; the settle asks for the close only when the answer says `wasOwed`. The first send cleared the flag, the second answers `wasOwed: false`, so nothing asks for the decision and the session stays until another turn ends.
- One post-merge turn settled twice at the same moment, while an older close is owed, can still send its second message without `sinceTurnId`. The settle whose clear finds nothing owed asks for the close anyway (its own turn does), and `sinceTurnId` is read only when the clear found it owed, so that message harvests this turn alone and not the turns since the older close.

## Done when
- A failed send of the decision leaves the flag set, or is retried
- A queued prompt that fails without a turn and leaves the queue empty makes the owed close be decided
- A test for each
- A clear of an owed close whose answer is lost and that is sent again still gets the decision made
- Two settles of one turn send the same `sinceTurnId`, and a test for each
