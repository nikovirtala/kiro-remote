# Fix what a review found in the retries, the event reads and the transcript

## Goal
A retry of a link, unlink, wait or stop waiting whose first call died answers what that call would have answered and has no second effect, also when something else goes wrong during the retry. A finished task never holds cut text without saying so.

## Notes
Faults found by a review:

1. `reserveIdempotency` tells a takeover from a fresh key by comparing ids when its own write is sent again after a lost answer. Link, unlink, wait and stop waiting mint no ids, so `[]` equals `[]`, the takeover reads as fresh and the recorded effect is dropped (200 for 201, 409 for 204, a second wait).
2. `waitForPullRequest` on a recovered run asks for the check again; when the queue refuses, `askForCheck` deletes the session's wait for that PR (maybe another call's) and throws, and the key is released with its effect. A first run has the same window, and its delete can fail too.
3. `getTurnHead` and the other reads behind `readActivity` and the events are not consistent reads, so a turn row that is not visible yet makes the read leave the turn out and move the cursor past its only event (SV-16).
4. `turn-store.ts` and `wait-store.ts` hold a task only while a gap shows; a turn that has ended whose ending event the query did not return completes for good with cut text.
5. `readActivity` throws a TypeError when the turns alone pass the character limit and there are no events; the skill promises more than docs/mcp.md ("Retrying safely") does; a recovered prompt retry after the session was deleted answers `running`.
6. Missing tests: `missing` at the bump of drainInbox and sendPrompt, a delete at the bump of a recovered prompt, `oweClose`, `patchSession` in `queueAllowsDelete`, a refused cancel that must not end a turn for a held task, `IdempotencyKeyLostError` answered as `idempotency-key-in-progress`, a `CMD#` row that cannot be written.

## Done when
- A test for each of faults 1 to 4 fails on main and passes with the fix; the lost answer, the takeover and the conditional writes also run on the AWS Emulator
- A recovered run never deletes a wait it cannot tell is its own, and a failed ask for the check does not lose the record that the wait was made
- `readActivity` answers when the turns alone pass the limit
- `kiro_get_transcript` and the kiro-remote-sessions skill say a result can be partial (`held: true`); the skill promises no more than docs/mcp.md
- Each test of fault 6 fails when its line is broken
- `pnpm check` passes
