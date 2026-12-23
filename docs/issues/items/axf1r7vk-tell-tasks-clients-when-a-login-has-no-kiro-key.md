# Tell Tasks clients when a login has no Kiro key

## Goal
An agent whose client uses MCP Tasks learns that its login has no Kiro key and what to do about it, the same way a client without Tasks can read it in the event log.

## Notes
Today the bridge writes "no Kiro key could be read for this login. Connect the assistant to kiro-remote again" only to the session's event log. A Tasks client doesn't read that log: the shipped skill tells it to skip it, and says that a failed task's error names the reason. What it gets instead:

- a follow-up: "The Kiro turn failed.", with no reason, because `failTurn` (packages/bridge/src/lambda-consumer.ts) settles the turn without one
- a launch: "The session's sandbox could not be started.", from `LAUNCH_FAILURES` in packages/mcp/src/tasks/turn-store.ts, because `failLaunch` ends as a plain `session_failed`

A client without Tasks can miss it on a launch too: the skill suggests waiting for `turn.completed` and `turn.failed` only, and the message comes as `session.info`.

A new login is in this state until its key is entered, and so is one whose key was removed. Found by two independent review runs of #49, which both mapped the result with `taskForTurn`. The bug is still on main at 4b7ea49.

A direction: carry `kiro_key_unavailable` as the reason on the settled turn and on the failed launch, and map it to the message in turn-store.ts.

## Done when
- A follow-up without a readable key ends as a failed task whose error says that the login has no Kiro key and that connecting the assistant again fixes it.
- A launch without a readable key does the same.
- A test covers each, from the bridge's command to the task's error.
- Other failures keep the errors they have today.
