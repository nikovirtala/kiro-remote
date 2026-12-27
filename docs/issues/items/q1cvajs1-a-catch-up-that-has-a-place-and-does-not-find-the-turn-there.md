# A catch-up that has a place and does not find the turn there waits 6 hours

## Goal
A turn whose row says `sending` and that Kiro never got (the worker died between the write of `sending` and the prompt) ends sooner than 6 hours after its redelivery.

## Notes
Found while fixing 0yf65jvh and 77fyvpsa. The row of a turn records that its prompt was about to be sent (`sendState: sending`, `turnOrdinal`). When the worker dies right after that write and before `session/prompt`, Kiro has no such turn: the redelivery starts a catch-up at the recorded place, the replay holds fewer turns, `planCatchUp` answers `turnFound: false` and the round stays pending. Nothing is written under the turn (the previous answer is never taken), and the turn ends at `CATCH_UP_MAX_AGE_MS` (6 hours) as `catch_up_expired`. Until then the session reads `running` and a person's next prompt waits on the queue. The window is the read of the delete mark and the engine's pipe, a few milliseconds, so it is rare, but the cost is 6 hours. The bridge cannot tell this turn from one whose Kiro has not recorded its `turn_start` yet, and nothing in this repository says how long Kiro takes to record it. Options: end the turn when the replay does not hold it some minutes after `sendingAt` (needs a measured bound), or ask Kiro for the session's running state if the engine offers it.

## Done when
- It is decided how long a replay may lack a turn whose prompt was about to be sent, with a measurement of how soon Kiro records `turn_start` after `session/prompt`
- A test shows the turn ending as failed once after that time, and a turn that Kiro records late still being caught up
