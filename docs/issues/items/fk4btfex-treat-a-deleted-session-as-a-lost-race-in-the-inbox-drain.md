# Treat a deleted session as a lost race in the inbox drain and sendPrompt

## Goal
`drainInbox` and `sendPrompt` bump a session's version with `updateSession(id, version, {})` to win or lose against a concurrent writer, and ignore the answer. A deleted session now answers `deleted` (nothing written), which they read as a win.

## Notes
`packages/core/src/service/inbox.ts` and `packages/core/src/service/index.ts` read the session's status before the bump, so only a delete that lands between that read and the bump is affected: the drain then claims inbox items and sends a wake prompt for a deleted session (the bridge drops it, and the items are dropped on the next drain), and `sendPrompt` stores and sends a prompt that the bridge fails with `session_deleted`. Before the change the bump of a deleted row succeeded, so this is not new, but the new answer makes it possible to say it. Found in ?23 (kc7awnne); left out of that change because `packages/core/src/service` was being changed by another pull request at the time.

## Done when
- `drainInbox` returns `contended` when `updateSession` answers `deleted` or `missing`, with a test that deletes the session between its read and the bump
- `sendPrompt` fails with the not-found answer for a session that answers `deleted` at the bump, with a test
