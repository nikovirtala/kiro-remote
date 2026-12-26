# 1.5 Never end a running turn with an automatic close

## Goal
An automatic close is carried out only for the turn it was decided after, and is put off or decided again otherwise.

## Notes
DL-14, DL-15 and DL-16. Design sections 5.4. The close names its turn (`packages/core/src/service/commands.ts`, `packages/github/src/wake.ts`, `consumer.ts`), and the bridge writes the mark on the three conditions. A session or a close from before this change counts as matching.

## Done when
- A close that meets a running turn, followed or detached, or a queued prompt is put off with `closeAfterQueue`
- The worked example where a person's turn comes between: no delete, the decision is made again, and the session stays because a pull request is open
- Pending wakes are dropped when the close is carried out and are still there when it isn't
- A redelivered close that finds the mark goes on, and one without a turn id still closes an idle session
