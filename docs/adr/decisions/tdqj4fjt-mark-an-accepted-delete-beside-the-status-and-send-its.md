# Mark an accepted delete beside the status, and send its command first

## Context
A delete is a command on the session's queue. While the consumer Lambda follows a turn, for up to about 13.5 minutes, the command waits behind it, and nothing shows that a delete was accepted. Prompts and wakes can start new work in the meantime. A delete has to be visible from the accepted call on, end the running turn the same way however long it has run, and never leave a session that says "being deleted" with nothing working on it. ADR sfnv3ncg made `deleted` final. It also said how a state between "asked to delete" and `deleted` would be locked: as an entry in `LOCKED_SESSION_STATUSES`. The design `docs/design/delete-during-a-turn.md` weighed what such a status costs. `status` is an input of `kiro_list_sessions`, so a new value changes that tool's schema for every client. It hides what the session does. And a turn that ends by itself in the same second would lose its result.

## Decision
An accepted delete is a time, `deleteRequestedAt`, on the session's META beside the status. It is written once and never changed or cleared, and the status goes on telling what the session does. sfnv3ncg expected a locked status here. This decision adds none: a marked session isn't locked, and only a write that gives it an active turn is refused. `LOCKED_SESSION_STATUSES` keeps `deleted` as its only entry, and the rule of sfnv3ncg stands.

The API sends the delete command first, then writes the mark, then fails the queued prompts. The command is the work, and the mark makes it visible and quick. The bridge writes a missing mark when it takes a caller's delete, before it calls Kiro, and a delete command that finds the mark is never put off.

A worker that follows a turn reads the mark every 2 seconds. When it is there, the worker writes the events it holds and returns without a settle, which frees the queue for the command that ends the turn. It also reads the mark before `session/new`, before `session/load` and right before it sends a prompt to Kiro. A read that fails counts as "no mark".

The repository refuses a write that gives a marked session an `activeTurnId`, so no caller can start a turn after an accepted delete. The write answers `deleting`, as it answers `deleted` today, and doesn't throw. A launch whose write is refused stores the id of its Kiro session alone, or deletes that session.

In the API, every call that changes a marked session is refused with 409 `session_deleting`, except another delete, an unlink and the end of a wait. Cancelling the task of a running turn is acknowledged, and nothing is sent.

Only a caller's delete may end a running turn. An automatic close names the turn it was decided after, and is carried out only when the session is `idle`, that turn is still the last one (`lastTurnId`, written together with `activeTurnId`) and no prompt is queued. When these hold, the bridge writes the mark, with the first two as conditions of that write. From then on the close is a delete like any other, and a redelivery asks none of this again. Otherwise, while a turn runs or a prompt is queued, it is put off with `closeAfterQueue`; when a later turn has ended, the decision is made again for that turn. Pending wakes are dropped only when the close is carried out. A session without `lastTurnId` and a close that names no turn, both from before this change, count as matching.

Options considered:
1. Do nothing and document the wait. No code, but a card can't offer an honest delete button.
2. A status `deleting`. The lock for it exists, with the costs named under Context.
3. The API deletes the session in Kiro itself. The fastest, but the API has neither the Kiro engine nor the right to read a login's key, on purpose.
4. The worker that sees the mark deletes the session. It saves about 2 seconds and adds a second path beside the command, which idle and detached turns need anyway.
5. The mark first, and a sweep that finishes marked sessions. A death between the two steps would then wait for the sweep, and a frequent sweep scans the whole table.
6. The command first, then the mark (chosen).

## Scope
The delete of a session through REST, MCP and the session view, the automatic close after a merge, and every write that gives a session an active turn, and every API call that changes a session: `packages/core/src/repo/repository.ts`, `packages/core/src/domain.ts`, the service's delete, queue and inbox in `packages/core/src/service/`, the bridge's `lambda-consumer.ts`, `cloud-session.ts` and `settle.ts`, and the close decided in `packages/github/src/wake.ts`. Sessions deleted in Kiro Web are not covered.

## Consequences
- A delete answers at once, every reader sees `deleting`, and with a worker free and Kiro answering the session is `deleted` within a minute, however long its turn has run.
- An agent in the session is stopped in the middle of a command. What it pushed stays, and the rest is lost.
- If the API dies between the command and the mark, the delete still happens, but waits for a followed turn as it does today.
- A command that the queue loses leaves a mark with nothing behind it. The reconcile therefore sends the delete again for a marked session whose mark is older than 25 hours.
- Following a turn costs one read every 2 seconds, about 400 for a turn of 13.5 minutes.
- While a sandbox starts or a session is loaded, it can take up to 60 seconds more for each call to Kiro before the worker looks again. When a worker was killed, the queue holds the command for up to 15 minutes.
- Code that wants to know whether a session is being deleted has to read the mark and not only the status. Whoever adds a call that changes a session has to refuse it with `session_deleting`, or name why it is an exception; the repository enforces only that no turn starts.
- An older version ignores the mark, so a rollback goes back to today's behaviour without harm to the data.
