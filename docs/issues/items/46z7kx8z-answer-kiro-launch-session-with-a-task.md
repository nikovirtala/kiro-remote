# Answer kiro_launch_session with a task

## Goal
A request that declares the Tasks extension gets the first turn's final text as the result of `kiro_launch_session`, covering provisioning and the first turn.

## Notes
The most common call and the slowest: provisioning plus a first turn take minutes, and the caller now gets a `provisioning` session view and has to run the wait loop. With the first turn's record written at acceptance (?1), this is a turn task: `working` (with a status message saying it is provisioning) until the turn starts, `failed` with `reason: session_failed` for a session that never provisions. A launch refused over the cloud-session cap stays a tool error, with no task.

## Done when
- `kiro_launch_session` answers with a task handle when the request declares the extension, and as before, byte for byte, when it does not or on the 2025 era (the `tools-list.json` fixture and the existing tests unchanged).
- `tasks/get` reports `working` while provisioning, `completed` with the turn's text, and `failed` with `session_failed`, covered in `tasks-interop.test.ts` on both transports.
- The smoke checks and the live e2e harness launch with Tasks.
- `docs/mcp.md` and the `kiro-remote-sessions` skill say a Tasks client can skip the wait loop after a launch.
