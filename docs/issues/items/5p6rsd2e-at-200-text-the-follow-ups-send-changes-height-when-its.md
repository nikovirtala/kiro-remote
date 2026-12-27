# At 200% text the follow-up's Send changes height when its label changes, and moves what is below

## Goal
The follow-up box keeps its height when its button changes label, at any text size, so that the footer and the pull requests below it do not move.

## Notes
Found in task 2.4 (m8wwpgp1) while measuring the pull request part at 390 pixels with text at 200% (body at 28px). Send is as wide as its longest label (`min-width: min(17em, 100%)` in packages/mcp/src/view/style.css), but at that size "Send after the running turn" wraps to two lines and "Send now" takes one, so the box is 39 px shorter after a turn ends, and everything below it moves up: the footer, Refresh and the pull requests. Text at normal size is not affected. A fix keeps the button two lines high where its longest label takes two, or stacks the hint and the button so that the label can wrap in the same room.

## Done when
- At 390 pixels with text at 200%, a turn that ends moves neither the footer nor anything below it
- A test in packages/mcp/test/browser/follow-up.test.ts measures it
