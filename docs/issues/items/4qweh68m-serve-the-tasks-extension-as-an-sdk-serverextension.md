# Serve the Tasks extension with the SDK's TasksExtension

## Goal
Replace the hand-written TasksExtension in packages/mcp/src/tasks/ with the SDK's (`@modelcontextprotocol/server/ext/tasks`, released in 2.6.0), installed as a ServerExtension through the server's `extensions` option, and remove the `afterToolCall` hook from the server factory.

## Notes
The first version of this issue kept our extension and moved only its wiring, because 2.5.0 had no ext/tasks. 2.6.0 has it, so the whole wire goes. The stores (TurnTaskStore, DeleteTaskStore, WaitTaskStore, KindTaskStore) stay ours, because the SDK's store is in-process. Tool answers stay byte for byte. Two intended differences: tasks/update requires `inputResponses` as the specification does, and the Tasks extension is listed before Skills in the capabilities (key order only, off-reference fixture captured again). adr:t01wmfmm supersedes adr:wacaw8qk for this.

## Done when
- The SDK's TasksExtension serves tasks/get, tasks/update and tasks/cancel, and a ServerExtension of ours wraps tools/call; the factory has no afterToolCall hook
- Every packages/mcp test passes, with only the tasks/update helper and the capability key order of the off-reference fixture changed
- The header of tasks-extension.ts and docs/mcp.md describe the new wiring
