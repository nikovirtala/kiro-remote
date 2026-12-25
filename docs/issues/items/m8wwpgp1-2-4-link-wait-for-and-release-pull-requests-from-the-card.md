# 2.4 Link, wait for and release pull requests from the card

## Goal
The card links and unlinks pull requests, waits for them and stops waiting, with the tools that exist.

## Notes
Design section 5.5, with SV-24, SV-29, SV-36, SV-47, SV-55 and SV-57 as in 2.2. A retry after a call that died can answer "not linked" for one that worked (issue `z6v7avz8`), so the session's record decides and not the answer.

## Done when
- Tests for each of the four actions: accepted by its answer, accepted by a read, and refused
- A pull request given as an address and as `owner/repo#n` counts as the same
- The fields are hidden when `kiro_capabilities` says that the GitHub feature is off
- Screenshots, wide and phone-sized
