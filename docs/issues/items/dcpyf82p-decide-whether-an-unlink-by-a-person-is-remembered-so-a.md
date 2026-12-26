# Decide whether an unlink by a person is remembered, so a harvest since a turn does not link the pull request again

## Goal
A pull request that a person unlinked is not linked again by a harvest that reads the turns since a turn (a decision asked for again, or an owed close).

## Notes
Found in task 1.5 (`zyttczxc`). Input: the harvest of T6 links a pull request, a person unlinks it, T7 runs, and a close decided after T5 arrives. The decision for T7 harvests every turn since T5 (`sinceTurnId`), reads T6's events again, finds the URL, and links it again. Unlinking leaves no trace that a harvest could check (`deleteLink` in `packages/core/src/repo/repository.ts` removes the rows). Nothing is lost: the session stays open longer, and the person can unlink it again.

This needs a decision first: is an unlink by a person remembered? Suggestion: remember it, as a record that the harvest checks before it links (and that a manual link by a person clears), so that a harvest never undoes what a person did. The alternative, to accept the repeat, is cheap and keeps the session for as long as the pull request is open.

## Done when
- The decision is made and recorded (an ADR if it is remembered)
- A test: the pull request that a person unlinked is not linked again by a harvest since a turn
