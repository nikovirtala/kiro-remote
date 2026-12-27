# Close a delete with no Kiro id only while the session still has none

## Goal
The write that closes a record for a session with no Kiro id requires that there is still no Kiro id, so a launch's late write of the id is not lost.

## Notes
Found in the review of pull request 97. markDeleted reads the session, finds no kiroSessionId, and closes it without asking Kiro, while a launch worker that stored the id before the closing write would leave a Kiro session that nothing names. It needs a launch worker beside the delete, which the FIFO group of the session prevents, so it is not reachable today. Related: k55r702j (a worker that dies after session/new). The closing write (finishDelete, repository patchSession) could carry the condition attribute_not_exists(kiroSessionId) for that case, and the delete then reads again.

## Done when
- The closing write of a delete that found no Kiro id is refused when an id is stored meanwhile, and the delete asks Kiro for it
- A test that stores the id between the read and the write
