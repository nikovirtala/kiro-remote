# What the last review of 2.4 left on the pull request part of the card

## Goal
The card's click on a pull request can always be seen, an error the card does not know is not said as no answer, and a screen reader is told what waits.

## Notes
Left by the last review of task 2.4 (m8wwpgp1), found again in 3.3. (1) What became of a click stands last in the part, so with a long list of rows it can be below the edge of a phone's screen: the person taps and sees nothing. (2) 'No answer came' is also said when the server did answer with an error that the card has no rule for (code unrecognised): the click is then not confirmed, and the words say that nothing arrived. (3) While one click on pull requests is out, the other buttons are aria-disabled, but a screen reader is not told that they wait for it, and the place's words are not tied to its buttons (aria-describedby).

Found in task 3.3 (3w77d8qc), in the delete's words: a prompt that is `delivered` while the session is still idle is not counted as a waiting prompt (the card takes it for the turn that starts).

Found in task 3.3: with text at 200% on 320 pixels, Keep it stands below Delete now in the delete's box.

## Done when
- The place of a click is in view after a click, also on a phone with a long list
- An error the card does not know is said as that, and the server's words are shown
- A screen reader hears that the other buttons wait, and the place's words are tied to its buttons
