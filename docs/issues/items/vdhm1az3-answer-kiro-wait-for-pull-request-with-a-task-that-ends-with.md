# Answer kiro_wait_for_pull_request with a task that ends with the wake turn

## Goal
`kiro_wait_for_pull_request` answers with a task that completes when the pull request has merged or closed and the wake turn it caused has finished; its result holds the pull request's final state and the wake turn's text.

## Notes
This lets an orchestrator chain sessions ("when A's pull request merges, tell me what B did about it") without polling `kiro_list_events`, and it is the only way a GitHub wake turn can get a task, since no tool call starts one.

It needs the wake turn to be minted when the wake is queued (the first child), and a path from the wait to the wake's turn id: check whether `wake.delivered` carries it, and keep the feed format readable by old readers if it has to. A wait can last days (the kinded task id). A pull request already merged or closed wakes the session at once.

To decide: what the task says when the wait is removed (`kiro_stop_waiting_for_pull_request`), whether `tasks/cancel` removes the wait, and the reason for a dropped wake (`wake.dropped`) or a deleted session.

## Done when
- The tool answers with a task handle when the request declares the extension, and as before when it does not.
- The task completes with the pull request's state and the wake turn's text after a merge, a close and an already-merged pull request, and fails with a reason for a dropped wake and a deleted session, each covered by a test.
- Removing the wait and `tasks/cancel` behave as the design decided, with tests.
- `docs/mcp.md` and `docs/github.md` describe the task.
