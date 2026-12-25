# 3.1 Find out what Kiro does with a turn when its session is deleted

## Goal
Delete a Kiro session while a turn runs, and see whether the sandbox stops or goes on working.

## Notes
The first step of issue `jntc4zjb`. It needs a connection to a deployed kiro-remote and a repository to push to. The turn pushes a commit every minute to a branch that is thrown away, so the last commit tells when the work stopped.

## Done when
- The time of the delete and of each commit, for a delete early in a turn and one late, on that issue
- One sentence that says whether deleted work can still reach GitHub, and for how long
