# Do not record a rejected pull request again when a close asks for its decision again

## Goal
A decision that a close asks for again harvests the last turn from the start of the log, and a candidate that the turn's own harvest rejected is recorded a second time as a `pr_link_rejected` event.

## Notes
Found in task 1.5 (`zyttczxc`). The bridge sends `{ kind: "harvest", turnId: <last turn>, afterSeq: 0, autoClose: true }` (`TurnSettler.askForDecision`) because the turn row does not hold the sequence number the turn began at, and a decision that skipped the harvest could close a session before the pull request of that turn is linked. Linking is idempotent, but `recordInfo` in `packages/github/src/harvest.ts` is not, and the scan reads the whole log of the session. Either store `afterSeq` on the turn row, or let the harvest skip a rejection that its log already holds.

## Done when
- The decision asked for again scans only the events of the turn it names
- A pull request that was rejected once is recorded as rejected once
