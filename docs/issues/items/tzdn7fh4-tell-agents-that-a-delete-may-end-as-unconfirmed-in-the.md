# Tell agents that a delete may end as unconfirmed, in the skill and the tool's description

## Goal
The kiro-remote-sessions skill and the description of kiro_delete_session say that a delete may be tried again for 24 hours and end as unconfirmed, so an agent knows to ask a person to look in Kiro Web.

## Notes
Left out of 2.2 (issue 4v8fxyc0, ADR 25z69sk5) on purpose: both change bytes that packages/mcp/test/fixtures/off-reference.json holds (resources/list for the skill, tools/list for the description, captured on main), and that file clashes with the sessions that change packages/mcp/src/view. Do it when those have merged: edit packages/mcp/skills/kiro-remote-sessions/SKILL.md and references/cloud-sessions.md, and the description in packages/mcp/src/tools.ts; regenerate the reference and tools-list fixtures; docs/mcp.md already says it (Deleting a session).

## Done when
- The skill says that a delete may be tried again for 24 hours, that the session reads deleting: true meanwhile, and that unconfirmed means look in Kiro Web
- The description of kiro_delete_session says so in one sentence, and tools/list differs from main in that description alone (names and input schemas unchanged, DL-24)
- The fixtures are regenerated and the tests pass
