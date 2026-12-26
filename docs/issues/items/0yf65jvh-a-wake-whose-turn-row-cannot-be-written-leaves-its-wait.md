# A turn whose row was not written is given the previous turn's answer

## Goal
A turn whose row failed to be written never gets another turn's events or answer, and never leaves a wake or a queued prompt that was not sent marked as sent. The turn is ended, or started again.

## Notes
Found in the review of task 1.3 (qwdgfdf4), and there before it. Worse than first thought: a person can be shown the previous answer as the answer to the new prompt.

The route, in `packages/bridge/src/lambda-consumer.ts`. A prompt command (a wake, or a queued prompt that a drain claimed) reaches `prompt`. `beginResume` records the turn id and writes the session as `running` with that `activeTurnId`; then `recordTurnStart` writes the turn row. When that write throws, the message is reported failed and delivered again. In `steer` the first check, `item?.activeTurnId === turnId`, now holds: it logs `prompt_idempotent_skip` and calls `catchUpLeftover`, which starts a catch-up for a `running` session with an `activeTurnId`: `afterSeq: 0` and no `turnOrdinal`. Without an ordinal `catch-up.ts` takes the last turn of Kiro's replay (`starts.length - 1`), which is the previous turn. The round answers `completed`, writes that turn's events, its answer text included, under the new turn's id, and sets the session to `idle`. The new prompt never reached Kiro. The queue entry (or the wake item) stays `delivered`. A wait task on the turn says "starting" until its time to live, or reads the old answer.

What I ran (in-memory fake, a scratch test that is not committed): an idle session with a previous turn, a claimed queued prompt `T1`, the write of the turn row refused once, the command sent twice. First delivery: one batch item failure, no turn row. Second: no failure, one catch-up scheduled with `turnId: T1`, `afterSeq: 0` and no `turnOrdinal`. `catchUpOnce` on it answered `completed` and wrote four events (`session.info`, `message.chunk`, `turn.completed`, `session.info`) under `T1`, with the text of the replay's last turn. The session went to `idle`, the queue entry stayed `delivered`, and the fake agent was never asked for `session/prompt`. What I only read: the same route for a wake (the same `steer` check and `prompt`; its items stay `delivered`) and for a launch (the launch skips through `launchAlreadyIssued` and `catchUpLeftover`, but its turn ordinal and replay differ), and the wait task's text.

## Done when
- A turn whose row was not written never gets another turn's events or answer: a test for a wake and a test for a queued prompt fail the write of the turn row after `beginResume`, deliver the command again, and show that no event of the previous turn is written under the new turn id
- The redelivery either starts the turn (the prompt reaches Kiro, its row is written) or ends it once as failed, and the queue entry or the wake item is not left `delivered` for a prompt that was not sent
- A wait on such a turn ends, or the turn starts again
- The same is shown for a launch
