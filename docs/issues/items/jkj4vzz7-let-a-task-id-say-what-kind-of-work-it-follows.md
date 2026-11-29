# Let a task id say what kind of work it follows

## Goal
A task id carries a kind (a turn, a delete, a pull request wait), the task store answers `tasks/get` and `tasks/cancel` by kind, and each kind has its own TTL.

## Notes
`packages/mcp/src/tasks/task-id.ts` encodes `[version, sessionId, turnId, createdAtMs, ttlMs]`, and an id always means a turn. Its version field lets `decodeTaskId` read the current ids beside new ones, so ids minted before a deploy keep working for their 24 hours. A wait can last days, so its TTL cannot be the turn's 24 hours (`TASK_TTL_MS` in `constants.ts`).

## Done when
- `decodeTaskId` reads today's ids and the new kinded ids, with tests for each kind.
- An id minted by the current code reads the same after the change (a test with a fixed id).
- A malformed id, or one of an unknown kind, answers `-32602 Task not found`.
- Each kind's TTL and poll interval live in `constants.ts`.
