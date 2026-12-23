# Describe the pull request linking rule in the shipped skill

## Goal
The kiro-remote-sessions skill tells an agent when a pull request gets linked to its session by itself, and when it has to link it by hand.

## Notes
packages/mcp/skills/kiro-remote-sessions/references/pull-requests.md still says, under "Harvest", that the server links a pull request URL in the agent's output when it is in one of the session's repositories. Since #49 that isn't enough: with `GITHUB_PR_TRAILER` on, the default, the pull request's description must also have the `Kiro-Remote-Session` line that names this session. One without the line is rejected as `trailer_not_for_session` and stays linked to nobody until someone links it by hand.

docs/github.md has the new rule. Only the skill, which is what agents read, was left behind. Found by a review run of #49. Still on main at 4b7ea49.

## Done when
- references/pull-requests.md says that a harvested pull request is linked only when its description names the session, and what happens to one that doesn't.
- It says how to find such a pull request (`pr_link_rejected` in the event log) and that `kiro_link_pull_request` links it.
- SKILL.md and the reference agree with docs/github.md.
