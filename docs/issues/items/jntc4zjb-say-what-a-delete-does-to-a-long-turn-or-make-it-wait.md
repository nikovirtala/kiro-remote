# Say what a delete does to a long turn, or make it wait

## Goal
Deleting a session while a turn runs does what the documentation says, however long the turn has been running.

## Notes
`docs/mcp.md` ("Which calls return a task") says that a delete waits behind any running turn, and the task of a delete says the same (`packages/mcp/src/tasks/delete-store.ts`). That holds only while the consumer Lambda follows the turn, which is up to about 15 minutes. After that the turn is handed to the catch-up function and the queue for the session is free (`turn_detached` in `packages/bridge/src/lambda-consumer.ts`). The next command is then handled at once, and `case "delete"` looks at the queued prompts but not at the running turn.

A probe that detached a turn and then sent a delete showed the session go from `running` to `deleted`, with the turn record still `running`. So the longest turns are the ones that are cut off, without a word to the caller. Whether Kiro stops the turn at once was not tested.

Either the delete waits for a detached turn too, or it stops the turn and says so. Stopping is useful when a turn is stuck, since a cloud turn cannot be cancelled. Whichever it is should be the same for short and long turns, or the difference should be documented.

## Done when
- A test deletes a session with a detached turn and shows the chosen behaviour
- The turn record does not stay `running` after its session is deleted
- `docs/mcp.md`, the tool description and the status message of the delete task say what happens to a running turn
