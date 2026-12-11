# Serve the Tasks extension as an SDK ServerExtension

## Goal
Move the hand-written TasksExtension in packages/mcp/src/tasks/ onto the `ServerExtension` that @modelcontextprotocol/server 2.5.0 added, so `tasks/get`, `tasks/update` and `tasks/cancel` register through `ctx.handle` and the task answer wraps `tools/call` through `ctx.use`, and the `afterToolCall` hook in the server factory goes.

## Notes
The module was written for 2.4.0, which had neither (its header lists the differences each gap forced, and adr:wacaw8qk records the choice). 2.5.0 still has no `ext/tasks` of its own, so the TurnTaskStore stays ours; only the wiring moves. The tool answers must stay byte for byte: the tools-list fixture, the task tests and the e2e Tasks cases are the check. If the SDK later ships `ext/tasks`, that is a separate decision.

## Done when
- TasksExtension attaches as a ServerExtension and the factory has no afterToolCall hook
- Every packages/mcp test and the e2e Tasks cases pass unchanged
- The header of tasks-extension.ts and docs/mcp.md describe the new wiring
