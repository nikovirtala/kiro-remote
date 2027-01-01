---
name: kiro-remote-view-component
description: Use when adding or changing any screen, row, timeline entry, control, disclosure or button in packages/mcp/src/view/ (the kiro-remote MCP App sessions card). A step-by-step recipe for DOM construction, keyed reconciliation, layout stability, button tests, accessibility and verification.
---

# Adding or changing a part of the card

Read [`kiro-remote-design`](../kiro-remote-design/SKILL.md) first for how it must look, and [`docs/design/session-view-design-spec.md`](../../../docs/design/session-view-design-spec.md) for the section of your part. This recipe is how to build it in the code that exists. All six slices of the redesign have landed; `ls packages/mcp/src/view/` before you import a module all the same.

## 1. Build the DOM with the helpers

Use `packages/mcp/src/view/dom.ts`:

- `el(doc, tag, className, text?)` makes an element. `text` is set as `textContent`.
- `setText(node, text)` and `setClass(node, className)` write only when the value differs, so a read that changes nothing touches nothing. `growText` adds to a log text so a screen reader hears only what is new.
- `sync(parent, items, key, make, update)` makes a parent's children a keyed list (see step 2).

Icons come from `icons.ts` (`sparkIcon(doc)`, `statusIcon(doc, kind)`, ...). A new icon is one more function there that calls its `svg(doc, ...)` box (`checkIcon`, `chevronIcon` and `branchIcon` are the newest), which sets `viewBox="0 0 16 16"`, `currentColor`, `aria-hidden="true"` and `focusable="false"`; swap an icon in place only when its kind changed (`dataset.icon`). `createElementNS` outside that file fails `design-rules.test.ts`.

Never use `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `DOMParser`, or `setAttribute` of `href`, `src`, `srcdoc`, `style` or `on*` (SV-25, checked by `page.test.ts`). Text from a session is text. A link is opened through the host, never built from session text.

Colors, type and motion for the part come from the tokens of the design skill (`--wl-*`, `--text-*`, `color-mix(in oklab, ...)` of tokens), not from literals. `design-rules.test.ts` fails on a literal.

## 2. Keep it keyed so focus and selection survive

The card re-reads every 3 seconds. A draw must update nodes in place:

- Give each list item a stable key (`data-key`): a tool call id, a turn id, a session id, a pull request. Draw lists with `sync`, and write the item's parts with `setText` and `setClass`.
- Do not rebuild a parent to change a child. Do not replace a node that may hold the focus or a selection.
- Wrap a draw that may remove the focused element with `focusedIn` before it and `keepFocus` after it, as `render.ts` does. Never take the keyboard from the chat: `focusedIn` already checks `doc.hasFocus()`.

## 3. Place it where nothing moves

- While the follow-up box is offered the card is `boxed` (`.card.boxed` in `style.css`): the log, title, status, footer and send button have fixed boxes. A new element above `footer.foot` must have a fixed size, or must not change size when a read changes its text.
- A part whose height depends on the width must not change it between the width the host first gives the frame (wide) and the card's final width, or the whole footer moves once at open. The composer pill keeps its button on its own row for this reason (`layout-shift.test.ts`).
- Anything that comes and goes (pull requests, delete, notices of a click) stands below `footer.foot`, so nothing above the last button moves.
- A button whose label changes (Send now, Send after the running turn, Copied) keeps the size of its longest label. Stack every label in one grid cell with only one seen, as `.discuss` does, or reserve the longest label's width, as `#compose-send` does with a hidden `::after` that holds `--send-longest`.
- Surfaces differ in height (inline, side pane, fullscreen). Do not fix a height that clips in a full-height container. In `.card.full-height` the log and the list take the room that `fillHeight` (`render.ts`) measures above the footer (`--fill-log`, `--fill-list`, never less than inline); a new part above the footer changes that room and must not change size on a read. A flex fill (`flex: 1 1 0; min-height: 0`) is not used: ext-apps measures the page with `height: max-content`, where it collapses. Check a new part in `multi-surface.test.ts` too.

## 4. Register every button

- Each new `button` or `summary` gets a row in `TABLE` of [`packages/mcp/test/browser/every-button.test.ts`](../../../packages/mcp/test/browser/every-button.test.ts): the key is its id, or the id of its part plus `[data-act=...]`, `[data-discuss]` or its class; `writes` says what it writes (or `null` for a read); `second` says what a second press may do, and why, where it is not "nothing".
- Add a state of that test that shows the button. The test cannot see a button that an existing place draws in a new case other than an offer, so add the state yourself. It fails for a row that no state shows.
- A write happens at most once per press. Use the card's idempotency key and the existing hold logic; do not write a second path around them ([the test](../../../docs/testing.md#the-session-view-turned-on)).
- A destructive confirm respects `DELETE_STILL_MS = 700` (`main.ts`): it ignores presses until it has been still that long. Do not shorten it, do not animate it.
- Disclosures (`details` and `summary`) open and close with no animation. The two below the footer share one look (`.pr-panel`, `.pr-summary`, and a `.disclosure-chevron` that `disclosureChevron(doc)` of `render-pulls.ts` appends once, after the line's text is set, so that `textContent` stays the words).
- A check that confirms a copy or a send is `flashConfirm(button, inline)` of `render.ts`, cleared by `clearConfirm`. It adds no words and no size: test the box before and during.

## 5. Accessibility and touch

- Visible focus ring on the new control: `outline: 2px solid var(--wl-accent)` with `outline-offset: 2px` on `:focus-visible` (`design-rules.test.ts` checks it).
- Announce a change a person must hear through the one `#announce` element (`role="status"`, `aria-live="polite"`). Do not add another live region for the same event.
- Targets of 44x44px on `@media (pointer: coarse)` (copy the `title-more-summary` rule).
- Inputs and textareas are at least 16px on a coarse pointer.
- Every icon has `aria-hidden="true"` and a word or an `aria-label` beside it.
- Keep `safeAreaInsets` working: padding comes from the `--safe-*` properties on `body`.
- Hover styles only inside `@media (hover: hover) and (pointer: fine)`.

## 6. Verify

1. Unit tests next to the code in `packages/mcp/src/view/`: `design-rules.test.ts` (the guardrails of spec section 9 and the contrast audit), `page.test.ts` (SV-25, SV-26, ASCII, size), `render.test.ts` (what is drawn), `views.test.ts` (what each view says). Add a case for the new part.
2. Browser tests in `packages/mcp/test/browser/`: `session-page.test.ts` (the page in a browser), `every-button.test.ts` (the button matrix), `layout-shift.test.ts` (CLS under 0.05 while polling) and `theme.test.ts` (Day and Night follow the host). Run the ones your change touches; `ci` runs all.
3. Run `pnpm check` in the foreground and read the result.
4. Take the contact sheet (`KIRO_REMOTE_SCREENSHOTS=<folder>` and `contact-sheet.test.ts`: Light and Dark at 390px and 680px, in `<folder>/contact-sheet/`), **open every shot**, and say in the PR what they show. Add a state to the sheet when your part is not in one of its seven (list, running, ended, pulls, delete, failed, empty). A screenshot that was not looked at is not a check.
5. Update the spec and both skills where your change alters a rule, a measure or the state of a slice.
