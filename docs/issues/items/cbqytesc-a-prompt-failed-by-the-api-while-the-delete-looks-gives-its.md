# A prompt failed by the API while the delete looks gives its turn two ends

## Goal
A turn whose prompt is failed at the moment the delete command decides who owns the turn's end has one end in the log, not two.

## Notes
Found in task 1.4 (`9gb0zaa7`, pull request 93) and named in its second review. `failQueuedPrompt` (`packages/core/src/service/queue.ts`) writes the prompt's status `failed` (with `prompt.failed` on the change feed, one transaction) and then, in a second write, the prompt's `turn.failed` (`queued_prompt_failed`) on the event log. The delete command's `endTurnOfDeleted` asks `endedByItsPrompt` (`packages/bridge/src/lambda-consumer.ts`): when the prompt has failed and its `turn.failed` is in the log, the prompt owns the end and the row is ended with no event. A caller (the API's `deleteSession` in its third step, or a drain that finds the mark) that has written the status and not yet the event at that moment makes `endedByItsPrompt` answer false: the delete writes `turn.failed` with `session_deleted`, and the caller then writes `queued_prompt_failed`.

What the review ran: the API held between its two writes, for a launch and for a queued prompt whose turn row was written; the delete command carried out meanwhile; the log then held `session_deleted` and after it `queued_prompt_failed` for the one turn.

How rare: the delete command asks Kiro to delete the session first and looks at the prompt afterwards, which takes seconds, while the caller's two writes are milliseconds apart; and the caller fails the prompts right after it writes the mark, before the delete command can be delivered behind a followed turn. It needs a caller that stalls between the two writes (a throttled write, a function paused), or a second caller.

The way out: the status and the event in one write, so that no reader sees one without the other. The event's number comes from the session's counter (`eventSeq` on META), so the write is a transaction of the prompt's row, the change feed's event and counter, and the session's counter and event row.

## Done when
- The status of a failed prompt and its `turn.failed` are written in one transaction, or a reader can tell a prompt whose event is on its way
- A test holds a caller between the prompt's status and its event while the delete command runs, for a launch and a queued prompt, and the turn has one end
