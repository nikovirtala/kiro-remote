# 1.6 Say what became of a turn whose session was deleted

## Goal
A task on a turn of a deleted session says whether the turn ran, had ended or never began.

## Notes
Design sections 5.6, the first point. `packages/mcp/src/tasks/turn-store.ts` and the read behind it, which gets one more field for a turn that had ended. Today the task always says that the session was deleted before the prompt ran. It depends on nothing else here, since the stored record already tells the cases apart.

## Done when
- The three texts of the design, each with a test through the task store, over stdio and over REST
- The task's status is the same as before in each case
