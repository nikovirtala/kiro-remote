# A due wake that meets the login's session limit has no later drain of its own

## Goal
A wake that is due while its login has the most sessions running is taken when a slot frees, without waiting for an unrelated event of its own session.

## Notes
Found in the third review of #92. `drainInbox` (packages/core/src/service/inbox.ts) answers `limit` when the owner already has `MAX_CLOUD_SESSIONS` other sessions running, and the items stay `pending`. Nothing asks for a later drain of that session: the settle (`wake_drain_deferred` in packages/bridge/src/settle.ts) and the webhook consumer only log it. The next drain comes with the next webhook for the session, or the settle of one of its own turns, and a session that is idle has none. The end of a turn in another session of the same login frees the slot and does not drain this one. This is so on main too. It matters a little more since ADR zkat313y: a wake whose turn ended with `not_sent` gets one delayed drain for the time it is due, and when that drain meets the limit it is spent, so the wake waits with no bound of its own. Options: a delayed drain when `limit` is answered (a loop that needs a bound, as zkat313y's), or a drain of the login's idle sessions with pending wakes when one of its sessions settles or is deleted.

## Done when
- A due wake that met the limit is taken once a slot is free, by a drain that something asks for
- A test: the login at the limit, a due wake answered limit, a session of the login settles, and the wake's turn starts
