# Keep a session whose lastTurnId a worker of the previous version left behind from being closed after a turn it did not see

## Goal
An automatic close is not carried out for a turn that a worker of the previous version started and ended, without writing `lastTurnId`, and that opened a pull request after the close was decided.

## Notes
Found in task 1.5 (`zyttczxc`, trap 4 of its comment). The close compares `lastTurnId` with the turn it names. A running turn is protected by the status condition, and a record without `lastTurnId` counts as matching, but a turn that an old worker ran to its end between the decision and the carrying out leaves `lastTurnId` unchanged, so the close matches. It lasts only as long as a deploy or a rollback. A fix would compare against the newest `TURN#` row (ULIDs sort by time) in the bridge before the mark, or have the decision read it.

## Done when
- A test where `activeTurnId` was written without `lastTurnId`, the turn ended and opened a pull request: the close is not carried out
- The cost of the extra read is stated
