# Keep a completed task completed when its session waits again or is deleted

## Goal
A task that answered `completed` answers `completed`, with the same result, on every later poll. Two paths that predate the task rule of xbgcbnej still change it.

## Notes
Found in the review of pull request 76 (issue afpkng09), which left them out of scope.

1. **A wait task follows a newer wake.** `getWaitState` (`packages/core/src/service/waits.ts`) takes the newest wake for the session and pull request created at or after the task's `since` (`.at(-1)`). To reproduce: `kiro_wait_for_pull_request { sessionId: S, pr: P }` as a task; P merges, the wake turn completes, and the task answers `completed` with that turn's text. Then S waits for P again (the PR was reopened and merges again, or any second wait for P on S) and that wait fires: the first task now reads the second wake, and answers `working` (the wake is pending or its turn runs) or the second turn's text.
2. **A turn task reads failed after its session is deleted.** `TurnTaskStore` (`packages/mcp/src/tasks/turn-store.ts`, `#settled` and `taskForTurn`) answers `failed` with `session_deleted` when the session is deleted, also for a turn that completed. To reproduce: `kiro_send_prompt` as a task; the turn completes and the task answers `completed`; then `kiro_delete_session`: the next poll of the first task answers `failed`, until the records are gone and it is not found.

## Done when
- A wait task keeps the wake (and its turn) it first followed to the end; a later wake of the same session and pull request does not change its answer
- A turn task that answered completed answers completed with the same text after its session is deleted, for as long as the records exist
- A test for each that polls the task before and after the change, and fails without the fix
- docs/mcp.md and decision xbgcbnej no longer name these two paths as exceptions
