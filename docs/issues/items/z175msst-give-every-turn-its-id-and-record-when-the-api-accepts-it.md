# Give every turn its id and record when the API accepts it

## Goal
The API mints a turn's id and writes its record before it enqueues the command that runs it, for a launch's first turn, for prompts in every `whenBusy` mode and for GitHub wakes. The bridge only moves a turn on from the state the API wrote.

## Notes
When a turn starts to exist depends on the path today:

- `whenBusy: "queue"`: `sendPrompt` writes the queued-prompt row before it enqueues, so the turn is readable at once. This is why it is the only call that gets a task.
- `steer` or `reject` to an idle session: `sendPrompt` mints the id (`genId`) and sends it on the command, but the turn row is written by the bridge (`recordTurnStart` in `packages/bridge/src/cloud-session.ts`) when the turn starts.
- `kiro_launch_session`: `launchSession` enqueues the launch command with no turn id; the bridge mints the first turn's id and writes its row.
- A GitHub wake: the turn is born in the bridge, with no caller.

A task needs a turn the caller can name and read the moment the call returns. This moves the ownership of turn identity from the bridge to the API, so it starts with a proposed ADR (the `adr` skill) and the design, not code.

To settle in the design:

- Whether the queued-prompt row becomes a turn in its first state, without weakening what `queue` guarantees (runs once, in order, a wake waits for the queue, a failure is always visible; `docs/mcp.md`, "What queue guarantees").
- What `putTurn` does with a row the API already wrote, and that a redelivered command (`launchAlreadyIssued`) stays a no-op.
- That stored records and event and feed formats stay readable by old readers.

## Done when
- The ADR is accepted.
- `launchSession`, `sendPrompt` (all three `whenBusy` values, idle and busy) and the queueing of a GitHub wake write the turn record before they enqueue, each covered by a core test.
- `getTurnState` answers for the returned turn id the moment the call returns, on every path, with a test per path.
- The queue guarantees in `docs/mcp.md` hold, and their existing tests pass unedited.
