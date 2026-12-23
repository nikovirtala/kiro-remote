# Run overlapping calls with one idempotency key once

## Goal
Two calls with the same `idempotencyKey` have one effect, also when the second arrives while the first is still running.

## Notes
`docs/mcp.md` ("Retrying safely") promises that a key runs at most once in 24 hours. `withIdempotency` in `packages/api/src/idempotency.ts` reads the key, runs the call and stores the result afterwards. Nothing marks the key as taken in between, so a retry that overlaps the first call runs too. The conditional write at the end only decides which result is stored.

A probe with two concurrent `kiro_send_prompt` calls and one key put two commands on the queue. Both answers named the same turn, so the caller never hears of the second one. A dropped connection is the usual reason to retry, and it is also when the first call may still be running.

Two smaller gaps in the same place: a Lambda that dies after the command is queued and before the result is stored leaves no trace of the key, and `getIdempotency` is not a consistent read, so a retry right after a success can miss it.

One way is to reserve the key before the call. That needs an answer for a retry that finds a reservation without a result. Another is to derive the turn or session id from the login and the key, so that the second write is refused by the condition that `putQueuedPrompt` already has.

The session views design (`docs/design/session-views.md`, SV-42) depends on this.

## Done when
- A test makes two overlapping calls with one key for a prompt, a launch and a delete, and each has one effect
- Both callers get the result of the same call, or the second gets an error that says the first is still running
- A call that fails can still be retried with its key
- A retry after the function died between queueing and storing has no second effect, or `docs/mcp.md` says that it can
