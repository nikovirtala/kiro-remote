# 1.2 Stop following a turn when the session is marked

## Goal
The worker that follows a turn sees the mark within seconds and returns, and the delete command behind it ends the turn.

## Notes
DL-3, DL-5, DL-6, DL-8, DL-9 and DL-22. Design sections 5.1, 5.2 and 5.6. In `packages/bridge/src/lambda-consumer.ts`: a third contender in the race of `runTurn`, the same stop in the catch-up, the mark that the bridge writes when it takes a caller's delete, and the reason `session_deleted` where Kiro says that a marked session is gone. A metric for the time from the mark to `deleted`.

## Done when
- With the fake engine, a mark during a followed turn: the worker returns within 5 seconds, writes the events it held, and does not settle, harvest or drain
- A followed turn and a detached one end the same way: one `turn.failed` with `session_deleted`, no `turn.completed`
- The turn that ends by itself in the same second stays `completed` (worked example)
- A delete command that finds the mark is never put off, whatever its source
- A failed read of the mark, and an event that can't be written after it, do not stop the delete
