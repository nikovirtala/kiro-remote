# Keep every prompt the API accepts on the session's prompt queue

## Context
A Tasks client can only follow a turn it can read the moment the tool call returns (`TurnTaskStore.create` refuses a turn it cannot read, and the call answers without a task). When a turn starts to exist depends on the path. A prompt sent with `whenBusy: "queue"` has its `QPROMPT#<turn id>` row written by `sendPrompt` before the command is enqueued, so it is readable at once. A `steer` or `reject` prompt to an idle session gets its turn id from `sendPrompt`, but the `TURN#` row is written by the bridge (`recordTurnStart`) when the turn starts, so until then nothing can be read. A launch's first turn has no id until the bridge mints one (`ulid()` in the consumer's `launch`). A GitHub wake is minted by `drainInbox` and recorded on the inbox items it claims before the command is enqueued, but no caller holds its id.

A record written before the turn starts has to end in a terminal state on every path where the turn never starts, or a task follows it for ever. In the bridge those paths are a `reject` prompt that finds the session busy (a logged no-op today), a `steer` that finds it busy (kept on the queue today), a command that cannot be enqueued, a lost command, and a launch whose sandbox never provisions.

The prompt queue already has a record with that life cycle: a `QPROMPT#` row is claimed once (`queued` to `delivered`), started once (`delivered` to `started`), fails with a reason that shows on the event log, the change feed and the session's `queue`, and a claim whose command was lost is taken back after `QUEUED_PROMPT_CLAIM_STALE_MS` and runs again under the same id. `getTurnState` and `GET /v1/sessions/{id}/turns/{turnId}` already read it while the turn has no row.

## Decision
Every prompt the API accepts for a session gets a `QPROMPT#` row before its command is enqueued, and its turn runs under that row's id:

- `whenBusy: "queue"` is unchanged.
- `steer` and `reject` to an idle session with nothing queued: `sendPrompt` writes the row already claimed (`delivered`, with `claimedAt`) and enqueues a prompt command with `queued: true`, the path a queue drain uses. The bridge starts it from `delivered` as it starts a drained prompt. When the session is busy by then, a `steer` goes back on the queue (`delivered` to `queued`, as the steer race does today) and a `reject` fails with the new reason `session_busy`, so it is no longer dropped without a trace.
- `kiro_launch_session`: `launchSession` mints the first turn's id, writes its row claimed and sends the id on the launch command. The bridge runs the first turn under it and moves the row to `started` when the turn row is written. A sandbox that never provisions fails the row with `session_failed` (the settle of a failed session already fails what is queued).
- A command that cannot be enqueued fails the row with `not_sent`, as it does for `queue`.
- The row records the prompt's `whenBusy` (absent on rows written before, read as `queue`), so the bridge can tell a `reject` from a `steer` when the session turned busy.
- A command without the new fields (enqueued before the change, or a GitHub wake) takes the path it takes today.

GitHub wakes keep their record where it is: the inbox items `drainInbox` claims under the turn id before it enqueues. No caller holds a wake's id, and a wake that cannot start returns its items to pending and runs later under a new id, so following a wake is the job of whatever starts the wait (?6), not of this record.

Options considered:
1. A provisional `TURN#` row written by the API, moved on by the bridge. Every path where the turn does not start needs a new write to end it, the bridge's redelivery check (`getTurn(...) !== null`) has to learn the difference, and the queue row of a steer that goes back on the queue would disagree with it.
2. Keep every accepted prompt on the queue (chosen). The queue's claim, start, release and failure rules already give the turn one record with a terminal state on every path, and its readers already exist.
3. Read a missing record as `working` for a grace period in the task store. No change to the data, but a lost command is indistinguishable from a slow one until the grace period ends, and the grace period has to outlast the command queue's worst delay.
4. Send every prompt through the queue as `queued` and let a drain start it. One path for all prompts, but every prompt to an idle session takes a second trip through the command queue, and the existing queue path would change.

## Scope
`sendPrompt` and `launchSession` in `packages/core/src/service/index.ts`, `QueuedPromptItem` and `putQueuedPrompt` in `packages/core/src/repo`, `LaunchCommand` in `packages/core/src/service/commands.ts`, the prompt failure reasons in `packages/core/src/schemas/feed.ts` (and the generated `prompt.failed` schema), and the launch and queued-prompt paths of the bridge consumer (`packages/bridge/src/lambda-consumer.ts`). It does not change the tools, their schemas or the Tasks module.

## Consequences
- A `steer` or `reject` prompt to an idle session and a launch's first turn are readable by `getTurnState` and `GET /v1/sessions/{id}/turns/{turnId}` the moment the call returns. A Tasks client gets a task for them without any change to the Tasks module (it creates a task for any turn it can read), so ?5 is met by this change; ?4 still needs `kiro_launch_session` to answer with a task.
- A lost command no longer loses a `steer` or `reject` prompt: after `QUEUED_PROMPT_CLAIM_STALE_MS` a drain of an idle session takes the claim back and runs it, as it does for a queued prompt.
- A session is busy from the moment a prompt is accepted, not from when its turn starts: a second prompt sent before the first one starts is refused (`steer`, `reject`) or queued behind it (`queue`), where before it raced it to the bridge.
- `kiro_get_session` lists these prompts in `queue` too (as `delivered`, then `started`), alongside the queued ones.
- A `reject` prompt that finds the session busy at the bridge now fails visibly (`session_busy`), where it was a logged no-op. `prompt.failed` and the `turn.failed` event say which `whenBusy` the prompt had; old events (all `queue`) read as before.
- A launch's first turn is on the queue while the sandbox provisions, so a wake or a queued prompt cannot start ahead of it. A launch row that stays `delivered` past `QUEUED_PROMPT_CLAIM_STALE_MS` on an idle session (a bridge that died after provisioning and before the turn started) runs again, as a follow-up turn.
- The queued-prompt row keeps its 7-day TTL; the `TURN#` row is still the record once the turn has started.
