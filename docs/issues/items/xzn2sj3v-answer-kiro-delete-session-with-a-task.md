# Answer kiro_delete_session with a task

## Goal
`kiro_delete_session` answers with a task that completes when the session is deleted, so a caller knows when its cloud-session slot is free.

## Notes
A delete is asynchronous: the command can wait behind a running turn, and until the bridge's `markDeleted` runs the session still counts toward `MAX_CLOUD_SESSIONS`, so "delete, then launch" can be refused with 429. `queueAllowsDelete` can hold a delete; the task then fails with the reason. A deleted session is hidden from `getSession`, so the store reads it as its owner, as `getTurnState` does. The stdio server reads through the REST API, which hides a deleted session, so the completed state must be readable there too.

## Done when
- The tool answers with a task handle when the request declares the extension, and as before when it does not.
- The task completes after the delete, and fails with a reason when the delete is held, on both transports, covered by tests.
- A launch made after the task completed is not refused for the deleted session's slot (a test).
- `docs/mcp.md` describes the task.
