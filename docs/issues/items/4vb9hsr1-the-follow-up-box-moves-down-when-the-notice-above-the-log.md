# The follow-up box can still move when a list of pull requests appears or a title changes

## Goal
Nothing above the follow-up box changes its height while a person types in it.

## Notes
Found in 2.2 (9zya5q1n). On a page that offers the follow-up box, the log has one height from the first paint (24rem) and rows scroll inside it; nothing watches the focus, the text or the time. The notice and the line about the box stand below the footer, and the list of pull requests stands there on every session's page. The title is two of its own lines high and the status word never shrinks, so nothing above the box changes its height after the first paint.

## Done when
A browser test that makes a link appear, and a title that wraps, while a person types, and the box does not move
