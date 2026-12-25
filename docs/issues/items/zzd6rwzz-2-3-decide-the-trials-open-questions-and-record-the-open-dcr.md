# 2.3 Decide the trial's open questions and record the open-DCR decision (Q-1, Q-2, Q-3)

## Goal
From the table in 2.2, decide Q-1 (discovery and `iss`), Q-2 (open DCR or CIMD only) and Q-3 (clients that send no scope), and record the registration decision as an ADR.

## Notes
Design section 10. A supported client that fails is a blocker: revert 2.1, open a fix task, and run 2.2 again. Recommendations are in the design. The ADR is "open DCR with scope and grant limits" or "CIMD only".

## Done when
- Each of Q-1, Q-2 and Q-3 has its answer in a comment, and the design's section 10 shows them closed.
- The ADR is proposed and accepted by Niko.
- If a client blocked, the revert and the fix tasks are linked.
