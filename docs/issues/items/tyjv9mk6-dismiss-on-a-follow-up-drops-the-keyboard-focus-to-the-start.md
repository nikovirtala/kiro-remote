# Dismiss on a follow-up drops the keyboard focus to the start of the page

## Goal
After Dismiss (or Discard) on a follow-up in the log, chosen from the keyboard, the focus goes to the next button of the log entry that follows, or to the follow-up box, and not to the start of the page.

## Notes
Found while fixing the same fault in the pull requests of task 2.4 (m8wwpgp1). In basic-host, a follow-up refused with "forbidden", Dismiss focused and Enter pressed: `document.activeElement` is `body` afterwards, because the entry with the focused button is removed (`drawFollow` / `sync` in packages/mcp/src/view/render.ts). A keyboard or screen reader user then starts again from the top of the card. The pull request part solves it in `renderPulls` (packages/mcp/src/view/render-pulls.ts): it notes the focused button before the draw and moves the focus to the next one, or to a fixed place, when the draw took it away.

## Done when
- Dismiss and Discard on a follow-up, from the keyboard, leave the focus on the next button or on the box
- A test in packages/mcp/test/browser/follow-up.test.ts presses Enter on Dismiss and checks where the focus is
