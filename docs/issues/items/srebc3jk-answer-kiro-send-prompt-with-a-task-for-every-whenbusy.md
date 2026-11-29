# Answer kiro_send_prompt with a task for every whenBusy

## Goal
A prompt sent with `steer` (the default) or `reject` to an idle session answers with a task, as `queue` does.

## Notes
`steer` is the default, so a client that leaves `whenBusy` out gets no task today. The turn id is already minted in `sendPrompt`; only the record was missing. A prompt refused in the call (`steer_unsupported`, or `reject` on a busy session) stays a tool error with no task. When the bridge keeps a steer on the queue because the session turned busy after the call checked, the task follows that turn.

## Done when
- `steer` and `reject` to an idle session answer with a task handle when the request declares the extension, with tests for both and for the steer the bridge keeps on the queue.
- Refused prompts still answer as tool errors, with no task.
- `docs/mcp.md` ("Which calls return a task") no longer limits tasks to `queue`, and the skill tells a Tasks client it needs `queue` only to run a prompt after a busy turn.
