# Answer a delete at once and let the backend end the running turn

## Goal
A delete that a caller asks for never makes the caller wait for a turn. The call answers at once, and the backend ends the running turn, closes its record and deletes the session, the same way for a short turn and a long one.

## Notes
**Today it depends on how long the turn has run.** While the consumer Lambda follows the turn, up to about 13.5 minutes, the delete waits behind it in the session's queue. After that the turn is detached to the catch-up function (`turn_detached` in `packages/bridge/src/lambda-consumer.ts`), the queue is free and the delete is handled at once, without a look at the turn, whose record stays `running`. `docs/mcp.md` and the delete task say that a delete waits behind any running turn.

Ending the turn is right because a running cloud turn can't be cancelled, so a delete is the only way out of a stuck one.

**Find out first: does Kiro stop the sandbox when a session is deleted during a turn?** If it goes on, the backend can stop following the turn but not end it, and a deleted session can still push commits. Then the goal changes: warn about it, or keep the delete waiting.

**This takes a short design before code.** What it has to settle:

- **The mark.** From the accepted call on, the session must show that it is being deleted. A new `status` value does not work: the worker that follows the turn overwrites it, it changes the input of `kiro_list_sessions` for every client, and the session limit would free the slot before Kiro has. A field of its own, such as `deleteRequestedAt`, avoids all three. Two questions come with it: what clears the mark when the delete can't be queued or is given up, since the session would refuse prompts for ever, and what a second delete, a new link and a new wait answer while it is set.
- **How a followed turn notices.** `runTurn` already races the prompt against a timer for detaching. A third contender can read the mark every few seconds and stop following. The delete command then runs, because the queue is free, so there is one path for both kinds of turn. The mark has to be read before `session/new` and `session/load` too, where the race has not begun.
- **Nothing starts after an accepted delete.** Three things do today: a launch's first turn when the delete comes while the sandbox starts (it runs although its prompt was already reported as failed), a GitHub wake already in the queue, and the next queued prompt when the ended turn settles.
- **Automatic closes are different.** `autoCloseIfDone` looks at queued prompts but not at a running turn, so a close can meet a turn that a person has just started. Only a caller's delete ends a turn. A close (source `webhook`) that finds one running is put off with `closeAfterQueue`, as it is for queued prompts. For a detached turn it cuts the turn off today.
- **A delete that Kiro does not confirm.** `markDeleted` logs a failed call to Kiro and closes the record anyway, so the session may live on there and hold a slot. How often it is tried again, and when it is given up, is open. A login without a Kiro key can never confirm.
- **The reason.** The turn did run, so "deleted before the prompt ran" is wrong for it, and so is `external`, which the bridge records when Kiro answers that a session is gone.

Issue `kc7awnne` comes first: without it, a worker that finishes late brings the deleted session back.

## Done when
- What Kiro does with a running turn when its session is deleted is checked and written in `docs/mcp.md`
- A caller's delete during a followed turn and one during a detached turn both end the turn, with a test for each. With a worker free and Kiro answering, the session is deleted within a minute
- From the accepted call on, the session shows that it is being deleted, refuses new prompts, and keeps its slot until it is deleted
- After an accepted delete no turn starts: not a launch's first turn, not a queued prompt, not a GitHub wake, with a test for each
- An automatic close never ends a running turn, with a test
- The turn's record, the event log and the task all say that the session was deleted while the turn ran
- A failed call to Kiro is tried again without a second call by the client, and what happens when it is given up is documented
- `docs/mcp.md`, `docs/rest-api.md`, `docs/deploy.md`, `docs/github.md`, the skill, the tool description and the message of the delete task say the same about a delete during a turn
