# Find a turn that Kiro took as steering by the id of its message, and follow a turn whose connection broke

## Context
ADR 8kq404jn records the turn's place among the turns of Kiro's history (`turnOrdinal`: the `turn_start` markers in the load replay before the prompt, plus one) and follows a turn whose prompt may have been sent at that place only. On 27 December 2026 (session 01MAW7R5GEY6RFKRP62XBXH5AW) that place never existed. Turn 2 broke at "The connection to the cloud session was lost before the turn finished" ten minutes after it started, and the bridge ended it as failed. Kiro went on with it for another hour. The next prompt was recorded at place 3, but Kiro took it as steering into turn 2: `steering_queued` with a message id (`steer-<uuid>`), then a user chunk with that id and `source: steer` inside turn 2, and no third `turn_start`. All 311 catch-up rounds loaded two turns, found none at place 3, wrote nothing and waited until `catch_up_expired` after 6 h, while Kiro had finished the work.

Counting is the bridge's own guess at where Kiro will put a turn. Here Kiro said where, with an id.

The other half is the lost connection. The engine's connection broke about ten minutes after the prompt in both turns of this kind in the logs (17 November and 27 December), and in the one that can be checked the turn ran on.

## Decision
A turn's row is written once, and says whether its prompt may have been sent. That stands as in ADR 8kq404jn: the row is written only when there is none, and a row that has ended is never written again. Before the prompt, and before the last read of the delete mark, the worker records on the row that the prompt is about to be sent, with the turn's place. A turn that its session holds and whose row says the prompt was not sent ends once as failed with `not_sent` and is not started again. A delivery of a command whose turn already has a row does not start it again.

What changes is how a turn whose prompt may have been sent is followed in Kiro's history.

- When the log holds a `steering_queued` or `steering_injected` event for the turn, Kiro itself said that it took the prompt as steering, with the id of the message. The turn is found by that id: it is what follows the message in the replay, up to the end of the Kiro turn that holds it (or the turn that the message opened, when Kiro replays it right before a `turn_start`). A replay that does not hold the message holds nothing, whatever turns it has at the recorded place, and the place is not used.
- Otherwise the turn is followed at its recorded place only, as before. When that place holds no turn, nothing is written for it, and the turn ends as a turn that does not finish ends.
- A turn whose `session/prompt` is answered with "The connection to the cloud session was lost before the turn finished" is not failed. It is detached at once and followed as any detached turn, because the engine's connection broke and the turn runs on in Kiro's sandbox. Every other error still fails the turn.

Options considered:
1. Keep counting and fix the count, for example by waiting for the turn before to end. Kiro can take a prompt as steering whenever a turn runs, whoever started it, so the count is wrong again at the next such prompt.
2. Find the turn by Kiro's id of the message when Kiro gave one, and by place otherwise (chosen). It uses what Kiro says about the turn and keeps the rule that a turn is never given another turn's answer: a turn at the recorded place that does not hold the message is not taken.
3. Fail the prompt when Kiro says it queued it as steering. Kiro does the work and the person is told it failed.
4. For the lost connection, keep failing the turn. The next prompt then meets a turn that still runs in Kiro, which is how the fault began.
5. For the lost connection, follow the turn (chosen). When Kiro does not go on with a turn whose connection broke, the turn ends at the 6 h limit instead of at once. That cost rests on one turn in the logs that did run on.

## Scope
`packages/bridge/src/catch-up.ts` (`planCatchUp`), `packages/bridge/src/kas-engine.ts` (`isConnectionLost`) and the end of a turn in `packages/bridge/src/lambda-consumer.ts` (`runTurn`, `runCatchUpOnce`). The turn row, and what ADR 8kq404jn decides about it, do not change. Not covered: a turn whose prompt never reached Kiro and waits for the 6 h limit (issue q1cvajs1).

## Consequences
- A prompt that Kiro takes as steering ends with the Kiro turn that took it, with the events that follow the message, so a person sees the turn finished when Kiro has finished. The events before the message stay under the turn that made them.
- A turn at the recorded place that someone else started in Kiro is no longer taken for a steered turn. ADR 8kq404jn listed that as a consequence.
- A steered turn and the turn that took it end with the same Kiro end, so both rows say completed.
- A prompt that Kiro queued as steering and never takes (its turn ends first and Kiro does not start the prompt) waits for the 6 h limit, as a turn that does not finish does.
- A turn that lost its connection keeps the session running while Kiro works on it, and the prompts behind it wait on the queue. A turn that Kiro dropped with the connection fails at the 6 h limit, not at once.
- The replay has to hold the message's user chunk for the id to be found. It did in the replay that the engine sent after it reconnected on 27 December. A `session/load` replay of that session was not read for this decision, because nothing may be sent to it. A pending round logs `by: steer` and `replayTurns`, so the next case shows what the replay held.
