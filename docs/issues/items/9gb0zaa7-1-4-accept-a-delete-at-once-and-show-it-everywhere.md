# 1.4 Accept a delete at once and show it everywhere

## Goal
The API sends the command, writes the mark and fails the queued prompts, every reader says that the session is being deleted, and other changes are refused.

## Notes
DL-1, DL-2, DL-12, DL-13, DL-23 and DL-24. Design sections 5.1, 5.3 and 5.6. `deleteSession` and the calls that change a session in `packages/core/src/service/`, the schemas, the REST routes, `packages/mcp/src/tasks/delete-store.ts`, `packages/core/src/service/activity.ts` (its field `deleting`). This is the task that turns the design on. The pages `docs/mcp.md`, `docs/rest-api.md`, `docs/deploy.md` and `docs/github.md`, the skill and the description of `kiro_delete_session` say that a delete ends the running turn.

## Done when
- Each row of the table in section 5.1 is a test: the function dies before the command, after it, and after the mark
- `deleting: true` in `kiro_get_session`, `kiro_list_sessions`, `kiro_wait_for_events`, the activity read and their REST routes, only while it is being deleted
- A table of every call that changes a session, each refused with 409 `session_deleting` or named as one of the exceptions, with a test that fails when a new call is in neither list
- The names and input schemas in `tools/list` are the same as before
- The delete task says "The session is being deleted.", and a marked session counts toward the limit until it is `deleted`
