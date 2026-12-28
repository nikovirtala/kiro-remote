# A sweep pass for links whose PR state drifted, and for an event that arrived before its link

## Goal
A link whose pull request merged or closed, but whose state still says open, is corrected, and the session it keeps from auto-close is released.

## Notes
docs/github.md (the sweep) says that a later pass, such as links whose PR state drifted, is one more entry in PASSES (packages/github/src/sweep/index.ts), and it is not built. So nothing makes up for a merged or closed event that arrives before the link exists at all (the webhook finds no link, wakes nobody and updates nothing), or for a state update that is lost. A link that stays open also keeps auto-close from ever closing the session. Found in review of #104, which makes the webhook's own read of the link consistent but cannot help an event that comes first.

## Done when
- A pass of the sweep reads GitHub for open links and writes the state the PR has, through updateLinkState, with source sweep
- A test where a PR merged before its link was made ends with state merged
