# 2.4 Apply the registration decision

## Goal
Make the pool's DCR settings match the ADR from 2.3: turn open registration off if the answer is CIMD only, or change nothing if it stays.

## Notes
If open DCR goes, the cleanup Lambda and its alarm (1.7, 1.9) and the WAF rule (1.10) are no longer needed; remove them here.

## Done when
- The pool's configuration matches the ADR (construct test and the smoke check's report).
- If nothing changes, this is closed with a comment saying so.
