# Design documents

Designs for kiro-remote, one file per problem. A design says why a change is shaped as it is. A decision that must stay true is recorded as an ADR in [`docs/adr/`](../adr/decisions/), and architecture decisions stay there.

| Document                                                  | What it holds                                                                                                                                  |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| [Session views in the conversation](./session-views.md)   | The accepted protocol and behavior design of the MCP App sessions card: tools, reads, pacing, actions, and the SV-n rules.                     |
| [Session view design spec](./session-view-design-spec.md) | The living visual and UX guide of the card: Wisteria Lily Day & Night tokens, type, icons, anatomy, motion, accessibility, and the PR roadmap. |
| [Delete during a turn](./delete-during-a-turn.md)         | How a session is deleted while a turn runs.                                                                                                    |
| [Kiro accounts](./kiro-accounts.md)                       | How a login decides which Kiro account a session belongs to.                                                                                   |

`session-view-design-spec.md` is a living visual and UX guide. It changes with every pull request that changes how the card looks. It is not an ADR, and it never overrides [`session-views.md`](./session-views.md) on behavior.

## Skills for agents

Two project skills turn the spec into rules an agent reads before it changes the card:

- [`kiro-remote-design`](../../.kiro/skills/kiro-remote-design/SKILL.md): tokens, color, type, copy, icons, motion, accessibility and the pre-merge checklist.
- [`kiro-remote-view-component`](../../.kiro/skills/kiro-remote-view-component/SKILL.md): the recipe for adding or changing a screen, row, control or button in `packages/mcp/src/view/`.

When a skill and the spec disagree, the spec wins and the skill is fixed in the same change.
