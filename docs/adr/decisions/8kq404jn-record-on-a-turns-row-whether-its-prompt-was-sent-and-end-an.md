# Record on a turn's row whether its prompt was sent, and end an unsent turn with a condition on that row

## Context
A worker gives a session its turn, writes the turn's row, loads the Kiro session and sends the prompt. When the worker stops or one of its writes fails, the command that started the turn is delivered again, and that delivery has to tell a prompt that Kiro never got from one that it may have got. Nothing in the stored record told them apart: the session held the turn and the row, if there was one, said `running`. A redelivery that took a turn whose prompt was never sent for one that ran looked for it in Kiro's history without knowing where it stood, took the turn before it, and wrote that turn's answer under the new one; the new prompt was lost without a word. Starting the turn again is no way out: the first worker may still be alive, or may have sent the prompt, and a prompt that is sent twice is worse than one that fails.

## Decision
A turn's row is written once, and says whether its prompt may have been sent.

- The row is written only when there is none, and says from the start that its prompt has not been sent. A row that has ended is never written again, so a turn that has ended stays ended.
- Before the worker sends the prompt, and before the last read of the delete mark that ADR tdqj4fjt keeps right before the prompt, it records on the row that the prompt is about to be sent, with the turn's place among the turns of Kiro's history. That write is refused for a row that has ended, so no prompt is sent for a turn that was ended in the meantime.
- A turn that its session holds, and whose row is missing or still says that its prompt has not been sent, is one whose prompt Kiro never got. When the worker stops or a write fails before the prompt, such a turn ends once, as failed with `not_sent`, and is not started again. A turn that fails for a reason of its own before the prompt, such as a session that can't be loaded, keeps that reason, and a turn in a session that is being deleted is ended by the delete. Of a worker that records that it is about to send and a delivery that ends the turn as never sent, the write that comes first stands: both are conditions on the same row.
- A turn whose row says that its prompt may have been sent is followed in Kiro's history at its own place only. When that place holds no turn, nothing is written for it, and the turn ends as a turn that does not finish ends.
- A delivery of a command whose turn already has a row does not start that turn again.

Options considered:
1. Store nothing and decide by the time since the turn began. A slow worker and a dead one look the same, so a prompt could be failed while Kiro runs it, or followed while it never arrived.
2. Record that the prompt was sent, after it is sent. A worker that stops between the prompt and the record leaves a turn that would be failed as never sent while Kiro runs it. Failing a turn that runs is worse than waiting for one that never ran.
3. Start the turn again when its prompt was never sent. The first worker may still be alive, and the prompt could be sent twice.
4. Keep the state on the session. The session is written by every worker and by the API, and the end of an unsent turn and the record of a prompt about to be sent have to be decided by one conditional write on one item; the place in Kiro's history belongs to the turn.
5. The turn's row, written once, saying from the start that the prompt has not been sent, and before the prompt that it may have been (chosen).

## Scope
The turn row in `packages/core/src/repo/` and what the bridge (`packages/bridge/src/lambda-consumer.ts`, `cloud-session.ts`) does with it when a turn starts, when its prompt is about to be sent, and when its command is delivered again. Not covered: the Kiro session that a launch leaves when it stops after Kiro made it (issue k55r702j); a turn that stops after the prompt was recorded as about to be sent and before Kiro got it, which is followed until a turn that does not finish ends (issue q1cvajs1); the retry of a wake whose prompt was not sent (ADR zkat313y); and a row written before this decision, which says nothing about its prompt and is followed as before, without a place.

## Consequences
- For a turn whose row was written under this decision, a person never sees the answer of a turn at another place in Kiro's history as its answer. A turn that someone else started in Kiro at the same place would be taken for it.
- Each turn costs one more conditional write of its row, before the prompt.
- A prompt that was not sent because a write failed or the worker stopped is reported as failed with `not_sent`, and the person sends it again.
- A delivery that finds a turn's row finishes what the end of that turn left undone rather than starting it; that finishing has to be safe to run more than once.
- `not_sent` also means that the bridge took the prompt and did not get it to Kiro, besides a prompt that never reached the bridge.
