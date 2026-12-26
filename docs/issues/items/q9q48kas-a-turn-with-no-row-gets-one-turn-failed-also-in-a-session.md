# A turn with no row gets one turn.failed also in a session without the mark

## Goal
When a session is closed as deleted outside kiro-remote (or by an automatic close) while it carries a turn whose row was never written, the turn gets one `turn.failed`, not three.

## Notes
Found in task 1.2 (`yame00wh`). Task 1.2 settled this for a session with the mark: `endTurnOfDeleted` in `packages/bridge/src/lambda-consumer.ts` leaves the end of such a turn to its queued prompt (`endedByItsPrompt`). Without the mark nothing was changed on purpose (1.2 stops if a turn in an unmarked session would end differently). For an unmarked session `closeDeletedExternally` writes `session_deleted_externally` for the turn, `failOpenQueuedPrompts` writes `queued_prompt_failed`, and `finishDelete` ends the turn the row names again, which writes `session_deleted_externally` a second time. `packages/bridge/test/delete-command-mark.test.ts` pins today's three events ("without the mark nothing changes: Kiro no longer has the session, and the turn with no row gets both events, as before"): change that test with the fix. How the state arises: a worker that died between the write that gives the session its `activeTurnId` and the turn row. Design section 7 expects one `turn.failed`.

## Done when
- A session without the mark, with an active turn that has no row and a prompt on the queue, gets one `turn.failed` for that turn when Kiro no longer has the session
- The test that pins the three events says one
