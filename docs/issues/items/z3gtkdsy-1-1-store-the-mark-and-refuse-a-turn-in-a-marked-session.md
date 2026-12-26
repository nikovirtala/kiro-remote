# 1.1 Store the mark and refuse a turn in a marked session

## Goal
The repository can mark a session as being deleted, refuses a write that starts a turn in it, and remembers a session's last turn.

## Notes
DL-4 and DL-10. Design sections 5.1, 5.3 and 5.4. In `packages/core/src/repo/repository.ts`, `repo/types.ts` and the memory fake: `deleteRequestedAt`, written once and only while the session is not `deleted`; the condition on every write that gives an `activeTurnId`, which answers `deleting` like it answers `deleted` today; `lastTurnId`, written together with `activeTurnId`. Nothing writes the mark yet, so nothing changes for anyone.

## Done when
- A second mark leaves the first time, and a deleted session refuses it
- A write with an `activeTurnId` on a marked session answers `deleting` and writes nothing, also when the mark lands between the read and the write; one that clears the field passes
- `lastTurnId` is there after a launch's, a prompt's and a wake's turn began, and stays when the turn ends
- The same cases pass on the emulator
