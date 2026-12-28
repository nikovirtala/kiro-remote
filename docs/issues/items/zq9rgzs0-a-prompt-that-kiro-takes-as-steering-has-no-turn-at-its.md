# A prompt that Kiro takes as steering has no turn at its place and waits 6 hours

## Goal
A prompt that Kiro takes as steering into a turn that runs is found by the catch-up and ends when Kiro's turn ends, and no turn is given another turn's answer.

## Notes
**When it can still happen.** A prompt is sent while Kiro runs a turn that the bridge does not follow: the bridge ended that turn for another reason than a lost connection (any other error, for example) and Kiro goes on with it, or a person writes in Kiro Web into a session whose turn runs. With a lost connection followed (rnv8ybra) the next prompt waits on the queue and cannot meet a running turn, so the fault of 27 December 2026 does not repeat that way.

**What Kiro sends** (session 01MAW7R5GEY6RFKRP62XBXH5AW, turn 01MAWG73MKFZXT05RMPE7EFDNB): the prompt's answer is `steering_queued` (a `session_info_update` with `_meta.kiro.messageId` of the form `steer-<uuid>`); later a `user_message_chunk` with the same `messageId` and `_meta.kiro.source: "steer"` inside the turn that runs, and `steering_injected`; no `turn_start` for the prompt. The turn's place by count (`turnOrdinal`) never exists in Kiro's history, so each catch-up round finds nothing (`turnFound: false`) and the turn fails at the 6 h limit as `catch_up_expired`. `catch_up_pending` logs `steeringQueued`, `turnOrdinal` and `replayTurns` for it.

**What has not been read.** A real `session/load` replay of a session after it took a steered message. The `user_message_chunk` with the message's id was seen in a replay that the engine sent after it reconnected (a burst marked `replay: true`), not in a `session/load`. Seven other sessions logged `steering_queued` (19 November to 1 December); what Kiro did with those messages was not read.

**A first try and why it was dropped.** Finding the turn by the message's id (a segment from the message to the end of the Kiro turn that holds it) was tried in the pull request that follows rnv8ybra, and shown wrong in three cases. A fix has to pass these as tests:
1. The log already holds work of the turn from before the message (the live stream of 27 December: B1 B2 before the message, and the replay B1 B2 B3 after it). The text must be written once, not twice ("B1 B2 B1 B2 B3").
2. A steering message that someone else sends into a turn that has its own `turn_start` (a turn that this bridge follows). That turn must not be taken over: its text must not be lost, and it must not wait 6 h, where the place by count finds it today.
3. A prompt that Kiro queued as steering and never took (its turn ended first). It must not end as completed with an empty answer, also when Kiro then runs the message as a turn of its own.

A turn is never given another turn's answer (0yf65jvh, 77fyvpsa, ADR 8kq404jn).

## Done when
- A test for each of the three cases above, which a fix must pass
- A real `session/load` replay of a session with a steered message is read, and what it holds for the message is written in this issue
- A prompt that Kiro takes as steering ends when Kiro's turn ends, or fails visibly, and does not wait 6 h
