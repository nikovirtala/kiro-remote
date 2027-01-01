# The card host fails to start the Inspector when its port is taken

## Goal
A browser test file does not fail because the port that `startCardHost` chose was taken between choosing it and the Inspector binding it.

## Notes
CI run for PR 123 at a0185d5, job `browser tests (2/4)`: `test/browser/discuss-note.test.ts` failed in `startCardHost` (`test/browser/card-host.ts:644`) with "MCP Inspector PORT IS IN USE at http://127.0.0.1:35989". The same file passed on the run before, and the PR changes no host code. The port is taken with `freePort()`, which closes its probe before the Inspector starts, so another process can take it in between. Other files in the shard run one after another, so the race is with a process outside the test.

## Done when
- A port that is taken between choosing and binding makes `startCardHost` choose another and start again, and a test shows it, not a retry of the job or a skip
