# Run overlapping calls with one idempotency key once

## Goal
Two calls with the same `idempotencyKey` have one effect, also when the second arrives while the first is still running.

## Notes
`docs/mcp.md` ("Retrying safely") promises that a key runs at most once in 24 hours. `withIdempotency` in `packages/api/src/idempotency.ts` reads the key, runs the call and stores the result afterwards. Nothing marks the key as taken in between, so a retry that overlaps the first call runs too. The conditional write at the end only decides which result is stored.

A probe with two concurrent `kiro_send_prompt` calls and one key put two commands on the queue. Both answers named the same turn, so the caller never hears of the second one. A dropped connection is the usual reason to retry, and it is also when the first call may still be running.

Two smaller gaps in the same place: a Lambda that dies after the command is queued and before the result is stored leaves no trace of the key, and `getIdempotency` is not a consistent read, so a retry right after a success can miss it.

One way is to reserve the key before the call, and to let the reservation run out: the API Lambda ends after 29 seconds, so an older reservation belongs to a call that died. Deriving the turn or session id from the login and the key helps for prompts and launches, but not alone: `sendPrompt` ignores that `putQueuedPrompt` refused the second write and sends the command anyway, and a call that died after storing the prompt must still have its command sent by the retry.

It shows for calls that are harmless to repeat, too. Of two overlapping `kiro_unlink_pull_request` calls with one key, the second answers that the pull request is not linked, which reads as a failure of something that worked.

The session views design (`docs/design/session-views.md`, SV-42) depends on this.

## Done when
- A test makes two overlapping calls with one key for launch, send, delete, link, unlink, wait and stop waiting, and each pair has one effect
- The second caller gets the result of the first call, or an error with a reason of its own that says the first is still running, over MCP and REST
- A key whose call died can be used again within a minute, not after 24 hours
- A retry after the function died has one effect, whether it died before or after the command was sent, for a prompt, a launch and a delete, with a test for each
- A call that fails can still be retried with its key
