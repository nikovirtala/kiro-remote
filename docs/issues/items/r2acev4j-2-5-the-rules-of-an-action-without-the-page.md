# 2.5 The rules of an action, without the page

## Goal
Plain functions decide what became of a click: which key it has, whether it was accepted, refused or is not confirmed, which turn is its effect, and what the note and the message say. No page uses them yet.

## Notes
Split from 2.1 to 2.4, so that it can be built beside phase 1. The rules of SV-23, SV-36, SV-39, SV-40, SV-47, SV-55, SV-56 and SV-57. The tasks that show them on the page stay 2.1 to 2.4. Design section 5.5.

## Done when
- Every rule of section 5.5, "What counts as the effect", "One click, one effect" and "When the answer is lost", is a test
- The worked examples of section 7 about a follow-up and a delete run as sequences of clicks, answers and reads
- The functions use no DOM, no clock and no random source of their own
