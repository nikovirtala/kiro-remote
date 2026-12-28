# A turn lost by a broken connection is failed while Kiro goes on with it, and the prompt behind it waits 6 hours

## Goal
A turn that Kiro has finished is seen as finished, also when the turn before it was lost by a broken connection.

## Notes
Session 01MAW7R5GEY6RFKRP62XBXH5AW, 27 December 2026. Turn 2 ended as `turn.failed` ("The connection to the cloud session was lost before the turn finished") 10 min 35 s after it started, while Kiro went on with it for another hour. The queued prompt (turn 3) was sent into the turn that Kiro still ran; its `turnOrdinal` was 3, and Kiro's history never had a third turn. All 311 catch-up rounds loaded fine, found two turns and none at place 3, and wrote nothing, until `catch_up_expired` after 6 h.

In the logs from 10 November to 28 December, 175 turns detached: 172 completed, 2 were stale and this one expired. Two turns failed with the lost-connection error (17 November, a launch, and this one), both at about ten minutes. Only this one could be checked, so that Kiro goes on with such a turn rests on one turn.

This change follows a turn whose `session/prompt` is answered with that error, as a detached turn (`turn_detached`, `reason: connection_lost`). The session stays `running`, the next prompt waits on the queue and runs after the lost turn has ended, as a turn of its own at its own place. Any other error still fails the turn. It is not q1cvajs1: the prompt was sent and Kiro got it. The prompt that Kiro takes as steering and is then not found is issue zq9rgzs0, opened with this one.

## Done when
- A test replays a turn, a turn lost by the connection, a queued prompt, a detach and rounds until the end, and fails without the change
- A lost connection in a session marked for deletion looks for the mark and starts no catch-up
- The two kinds of error side by side: the lost connection is followed, any other error fails the turn at once
- docs/deploy.md says what the bridge does and that it rests on one turn that could be checked
