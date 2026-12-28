# Open a pull request daily that moves the kiro-cli version, and merge it when CI is green

## Goal
A daily job checks https://prod.download.cli.kiro.dev/stable/latest/manifest.json for a stable kiro-cli newer than packages/bridge/kiro-cli.version, rewrites that one line in a pull request, and merges the pull request when ci is green. Job engine of CI then decides on its own whether the new engine starts and answers; a red ci leaves the pull request open for a person.

## Notes
Builds on the issue that moved the version into the repository: the version is one line a script can rewrite without parsing code, nothing else repeats it, and the engine smoke (scripts/engine-smoke.sh) fails when the engine does not start, exits, answers differently or not at all. Out of scope there, and open here: where the job runs (a scheduled GitHub workflow with a token that may open and merge pull requests, or the existing automation), how a Kiro release that the install script does not yet serve is told from a real failure, and whether a major version waits for a person. The pipeline may later start one real session after such an upgrade; that is not part of this issue.

## Done when
- A scheduled job opens a pull request that changes only packages/bridge/kiro-cli.version when Kiro has a newer stable release, and opens none when it has not.
- It merges that pull request when ci is green on its last commit, and leaves it open, with the failing job's name, when ci is red.
- A run with a wrong expectation (a version the install script does not serve) is shown to leave the pull request open.
