# Answer a delete at once and let the backend end the running turn

## Goal
A delete never makes the caller wait for a turn. The call answers at once, and the backend ends the running turn, closes its record and deletes the session, the same way for a short turn and a long one.

## Notes
Today it depends on how long the turn has run. While the consumer Lambda follows the turn, up to about 15 minutes, the delete waits behind it in the session's queue. After that the turn is handed to the catch-up function (`turn_detached` in `packages/bridge/src/lambda-consumer.ts`), the queue is free and the delete is handled at once, without a look at the running turn. A probe that detached a turn and then sent a delete showed the session go from `running` to `deleted`, with the turn record still `running`.

`docs/mcp.md` ("Which calls return a task") and the task of a delete (`packages/mcp/src/tasks/delete-store.ts`) say that a delete waits behind any running turn, which is true for short turns only.

Ending the turn is right because a running cloud turn can't be cancelled, so a delete is the only way out of a stuck one.

What this asks of the backend:

- **A state in between.** The session has none today, so between the call and the delete it looks like any other. Another client can send it a prompt, and a view that is opened again shows nothing. The accepted delete should be visible on the session.
- **A short turn has to notice.** The delete command waits in the same queue group as the turn that the consumer is following, so the consumer has to learn of the delete some other way, for instance from the session's record.
- **Not known yet:** whether Kiro stops the sandbox's work when a session is deleted during a turn. If it goes on, a deleted session could still push commits.

## Done when
- A delete during a turn that the consumer follows, and one during a detached turn, both end the turn and delete the session within a minute, with a test for each
- The turn record ends with a reason that says the session was deleted, and never stays `running`
- From the accepted call on, the session shows that it is being deleted, and refuses new prompts
- A delete that fails halfway is finished by the backend, without a second call
- What Kiro does with a running turn when its session is deleted is checked and written in `docs/mcp.md`
- `docs/mcp.md`, the tool description and the status message of the delete task say that a delete ends a running turn
