# Try again, Discard and Dismiss of a click on pull requests move the delete line up under the pointer

## Goal
When the place of a click on pull requests shrinks or goes after a press, nothing moves up under the pointer or the finger (SV-61).

## Notes
Found in PR #110 by every-button.test.ts: in 'a link that is not confirmed', Try again makes the place say Linking… with no buttons, the part is shorter, and #del-summary, the line that opens the delete, comes up under the pointer; a second click 180 ms later opens the delete box. It writes nothing: Delete now takes only a press that began on it after 700 ms of stillness (design 5.5). Dismiss and Discard take the place away and do the same. The place could keep its height until the person moves away, or stand where nothing is below it.

## Done when
A press with a pause after Try again, Discard and Dismiss in every-button.test.ts lands on no other button, and it fails when the place shrinks under the pointer
