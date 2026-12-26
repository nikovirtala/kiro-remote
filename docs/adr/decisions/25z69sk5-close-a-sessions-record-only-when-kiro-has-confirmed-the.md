# Close a session's record only when Kiro has confirmed the delete, or as unconfirmed

## Context
When Kiro doesn't answer a delete, the bridge today logs it and closes the record as `deleted`. The session may live on in Kiro, go on working and hold one of the login's slots, and nothing here shows it. Kiro says that a session is gone through `session/load`; what `session/delete` answers for a session that is gone is not known. A failed command comes back from the queue after 15 minutes, and the queue keeps a command for 4 days, without a dead-letter queue. The design is `docs/design/delete-during-a-turn.md`, sections 5.1 and 5.5.

## Decision
A session with a Kiro id is `deleted` only when Kiro has confirmed it: `session/delete` succeeded, or a `session/load` after a failed call says that the session does not exist. A session that never got a Kiro id is closed at once. For a session with the mark, its turn and prompts end with `session_deleted` and `deletedReason` is never `external`, whichever worker finds that Kiro no longer has it.

Until then the delete is tried again without a call by the client. The next attempt comes after as long as the mark (`deleteRequestedAt`) is old, held between 30 seconds and 15 minutes. The bridge sets that wait as the visibility timeout of the one message before it reports the failure. No counter is stored.

Two things close the record without an answer from Kiro, with `deletedReason: "unconfirmed"` and a text that tells the person to look in Kiro Web: a login whose key does not exist, is empty or is scheduled for deletion, and an attempt that fails later than 24 hours after the mark. Every delivery for a session that has a Kiro id and is not yet `deleted` asks Kiro first, unless the login has no usable key. A key that can't be read for another reason is a failed attempt like any other.

The reconcile sends the delete again for a marked session that is not `deleted` and whose mark is older than 25 hours. That command gets one attempt.

Options considered:
1. Close the record whatever Kiro says, as today. Simple, and wrong in the case that matters.
2. Try for ever. A session that Kiro never confirms would hold a slot and say "being deleted" with no end.
3. Try at a fixed 15 minutes, as the queue does. A fault of a few seconds would then cost 15 minutes.
4. Waits that double up to 15 minutes, for 24 hours, and then `unconfirmed` (chosen). The cap doesn't grow to hours, because an attempt is cheap and a longer wait would hold the slot for that much longer after Kiro is back.

## Scope
How the bridge carries out a delete command and closes the record (`packages/bridge/src/lambda-consumer.ts`, `packages/bridge/src/cloud-session.ts`), the scheduled reconcile, and every reader of `deletedReason` in core and the API. It holds for a caller's delete and for an automatic close once its mark is written.

## Consequences
- `deleted` means that Kiro said so. The one exception has its own name, and a metric that should stay at zero.
- While Kiro is down, a session shows as being deleted and keeps its slot, for up to 24 hours. Kiro probably still counts it too.
- A long fault costs about 100 attempts for each session. One that hangs takes up to 3 minutes and holds one of the bridge's workers (30 by default) for that time.
- After 24 hours a session may live on in Kiro. The person is told where to look, and nothing here looks again.
- The 24 hours have to stay well under the queue's 4 days, and the reconcile's 25 hours above the 24.
- `deletedReason` has a new value. Code that reads any reason as "deleted outside kiro-remote" has to tell the two apart, also in a retry of a delete with its key, which answers success for `unconfirmed`.
- That the Lambda event source keeps a visibility timeout set for one message is not proven yet. It is checked first when this is built. If it doesn't, a failed delete comes back after 15 minutes each time.
