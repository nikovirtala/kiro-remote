# A wake or an unqueued prompt delivered again after its turn ended starts the turn again

## Goal
A command that carries a turn id and is delivered after its turn has ended (completed or failed) starts no second turn.

## Notes
Found while testing 0yf65jvh. It is older than that fix and is on main. A wake command (`trigger`, `whenBusy: reject`) or a prompt command without `queued` that is delivered a second time after its turn ended finds the session `idle` with no active turn. `steer` has no row to look at (a queued prompt has its queue entry, and `startQueuedPrompt` skips one that is not `delivered`); `issuedTurns` only knows the turns of this container. A fresh container runs the turn again and Kiro gets the prompt twice. Reproduced on the in-memory fake: a wake command sent to one worker and then to another gives two `session/prompt` calls, on main and on this branch. SQS delivers a message twice rarely, and the visibility timeout and the five minutes of the command queue's deduplication do not cover a duplicate that arrives after the first was acknowledged. A fix reads the turn's row (`getTurnSend`) before it starts a turn that carries an id, and skips when the row exists; a turn that ended unsent and has no row would need the row written (a failed row) when the turn is ended.

## Done when
- A test delivers a wake command and a prompt command twice, the second time to another worker after the turn ended, and Kiro gets the prompt once
- The turn that ended as never sent (no row) is covered as well
