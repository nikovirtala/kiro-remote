# 1.3 Start nothing in a marked session

## Goal
No launch, prompt or wake starts a turn after an accepted delete, and a launch never loses the id of its Kiro session.

## Notes
DL-7, DL-11 and DL-26. Design sections 5.2 and 5.3. The bridge reads the mark before `session/new`, before `session/load` and right before it sends a prompt. The drains of the prompt queue and of the inbox (`packages/core/src/service/queue.ts`, `inbox.ts`) treat a marked session as a deleted one.

## Done when
- The two worked examples, a delete while the sandbox starts and one while the session is loaded, are tests, and Kiro never gets the prompt
- The launch's Kiro id is stored, or its Kiro session is deleted when that write fails too
- A queued prompt fails with `session_deleted` and a waiting wake is dropped with the reason it has today
- A read of the mark that fails lets the work go on
