# stop waiting for an engine that a signal has killed

## Goal
Stopping an engine returns when the engine is already gone, however it ended.

## Notes
StdioJsonRpcTransport.stop() (packages/bridge/src/transport.ts) returns early only when exitCode is set. A child killed by a signal, such as the kernel's out-of-memory killer, has exitCode null and signalCode set, so stop() waits for an exit event that has already happened. The invocation then hangs until the function times out. A child that never started (ENOENT) has the same problem. Read from the code while building the Kiro keys, not seen in production.

## Done when
- A test kills the engine with SIGKILL, then stop() returns.
- A test starts an engine from a path that does not exist, then stop() returns.
