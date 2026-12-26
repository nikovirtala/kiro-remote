# Show an agent's text formatted in the session view

## Goal
The text that Kiro writes reads in the card as it was meant: headings, lists, bold words, code and links, and not their Markdown signs.

## Notes
Seen in Claude's desktop app on 2026-12-26, the day the view went live. A turn's answer is mostly lists, code words and bold labels, and the card shows them as `**Description:**` and `\`cause\``. The design (docs/design/session-views.md) says nothing about it, so it is a decision to make and not a fault of the page.

What a solution has to respect: the text comes from an agent and can hold anything, so it is never put in the page as HTML; the page has a size budget, and it is one inlined file under the host's content security policy; growing text is appended to what is there (SV-19 and the review of pull request 77), and half a Markdown sign must not make the text jump; a link opens through the host. A small subset may be enough: paragraphs, lists, bold, inline code, code blocks and links. Screen readers gain from real lists.

## Done when
- What is rendered, and what stays as text, is decided and in the design, with the page's size before and after
- Text that holds HTML, a script or an unusual link is shown as text, with tests
- A turn that is still being written doesn't flicker or lose a selection
- Screenshots of a long real answer, phone and desktop, light and dark
