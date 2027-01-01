---
name: kiro-remote-design
description: Use before styling or changing how the kiro-remote MCP App sessions card looks or behaves for a person, and before merging any change in packages/mcp/src/view/ or packages/mcp/src/mcp-apps.ts. Covers design tokens, Wisteria Lily Day & Night colors, typography and copy, inline SVG icons, motion, accessibility, performance budgets, and MCP App surfaces (inline, fullscreen, Antigravity aux_pane and global).
---

# kiro-remote design

The source of truth is [`docs/design/session-view-design-spec.md`](../../../docs/design/session-view-design-spec.md). Read the section for your change before you start. If this skill and the spec disagree, the spec wins, and you fix the skill in the same change. Behavior of the card is in [`docs/design/session-views.md`](../../../docs/design/session-views.md) and wins over the spec on behavior.

Direction D1: a Conversation Native card (thread, inbox list, pill composer) in Wisteria Lily Day & Night colors.

**Landed:** PR 2. `style.css` has the `--wl-*` tokens and the `--text-*` scale in one `:root` rule, and the guardrails run in CI: `packages/mcp/src/view/design-rules.test.ts` (checkers in `design-rules.ts`, which a new slice calls on its new files), `test/browser/layout-shift.test.ts`, `test/browser/theme.test.ts`, and the contact sheet `test/browser/contact-sheet.test.ts`.

**Landed:** PR 3. The inbox list (32px orbs, urgency edges, empty state) and the shared `icons.ts` (spark, shield, cross, spinner, dot).

**Landed:** PR 4. The detail view is a thread: header with a chevron Back and one status glyph and word (`#status-icon` before `#status`), a right-aligned user bubble, the GitHub wake pill, plain Kiro prose, indented traces with SVG glyphs, the "Kiro is working" dot-wave at the end of a running turn, a pill Discuss in chat, and the pill composer (`.compose-pill`). `icons.ts` has `check`, `chevron` and `branch`.

**Landed:** PR 5. Pull requests are wrapping chips (mono ref, state glyph from `branch`, `check` or `cross`, no middle dot, a fixed state slot), the two disclosures below the footer match (custom chevron, no triangle, no animation), primary buttons and pills press with `scale(0.97)`, and a copy or an accepted send flashes a check (`.confirm-glyph`) in the same box.

**Landed:** PR 6. The card runs inline, in Antigravity's side pane (`aux_pane`) and sidebar view (`global`), and full screen, with one layout (`surface.ts`, `renderSurface` and `fillHeight` in `render.ts`, `test/browser/multi-surface.test.ts`). The header's `#fullscreen` toggle asks the host through `app.requestDisplayMode`. `icons.ts` has `expand` and `collapse`. The server sends the Antigravity entrypoints and `prefersBorder: false` (proposed ADR `c0zam4ng`). All six slices of the roadmap have landed.

## Tokens & Color Rules

- Palette is `--wl-*` (spec section 4): defined once in `:root` as `light-dark(day, night)`, with `color-scheme: light dark`. Theme follows the host through `applyDocumentTheme(ctx.theme)`, which sets `data-theme` and an inline `color-scheme` on the root; `:root[data-theme=...]` rules set `color-scheme` too. Host style variables give fonts only, never colors.
- No color literal (hex, `rgb()`, `hsl()`, `oklch()`, named) outside the `:root` rule. Everywhere else: `var(--wl-*)`, `currentColor`, `transparent`, or `color-mix(in oklab, <token> N%, <token>)`.
- One accent, `--wl-accent` (purple): actions, focus ring, links, live state. Status hues are the only exceptions: `--wl-ok` done, `--wl-warn` waiting or stale, `--wl-bad` failed or destructive, `--wl-info` outside information. Running uses the accent, idle uses `--wl-ink-faint`.
- Text sits on `--wl-bg`, `--wl-surface`, `--wl-accent` (with `--wl-accent-ink`) or `--wl-bad` (with `--wl-bad-ink`, for destructive buttons). Never on a derived mix unless the contrast audit covers the pair. All text pairs are at least 4.5:1.
- Elevation is a surface step (`--wl-surface`, `--wl-surface-hi`), not a shadow. No gradients without a job.
- Changing a token value: update spec section 4.1 (hex, OKLCH, ratios), `EXPECTED_TOKENS` in `packages/mcp/src/view/design-rules.ts` and `style.css` in the same change. Tests never read `docs/`.
- A filled variant of a button (`.btn.primary`, `.btn.danger`) sets its own background in its `:hover`, or the base `.btn:hover` washes it (`checkHoverKeepsFills`).

## Type & Copy

- Sizes come from `--text-*` (`--text-title` 16px, `--text-prose` and `--text-button` 14px, `--text-trace` 13px, `--text-mono`, `--text-meta`, `--text-hint` 12px), never a literal size for a new role.
- `--font-sans` for UI and prose, `--font-mono` for commands, repos and PR refs. Natural casing: no `text-transform`, no ALL-CAPS eyebrows.
- `font-variant-numeric: tabular-nums` on ages, counts and PR numbers.
- Inputs are at least 16px on `@media (pointer: coarse)`.
- Active voice, sentence case, verb buttons. Existing button words that the tests and `docs/session-view.md` name stay unless you update both.
- No `(completed)`, `(failed)`, `(in progress)` or bare `...` text: a status glyph plus the title, with an accessible name on the glyph. One status per place.
- No middle-dot metadata soup (`a · b · c`). Use separate elements, chips or lines.
- Empty and error states say what is true and what to do next. No blame, no exclamation marks.
- The built page is ASCII only: `&hellip;` and `&larr;` in the template, `\u2026` in script strings.

## Inline SVGs

- Built only with `document.createElementNS("http://www.w3.org/2000/svg", ...)` in the one shared module `packages/mcp/src/view/icons.ts` (`createElementNS` anywhere else fails `design-rules.test.ts`). A new icon is one function that calls its `svg(doc, ...)` box.
- `viewBox="0 0 16 16"`, shown at 12 to 16px, `currentColor`, `aria-hidden="true"`, `focusable="false"`. Meaning comes from a word or an accessible name beside it.
- Never `innerHTML`, `<img>`, `data:` URIs, external URLs, icon fonts, emoji icons, or `setAttribute("style", ...)`. This keeps SV-25 and SV-26 true.

## Anatomy & Multi-Surface Rules

- List: inbox rows with a 32px status orb (Running spark with pulse, Waiting for permission amber shield, Failed cross, Starting spinner, Idle dot) plus the status word. Waiting and Failed are visibly more urgent than Idle. Empty state is inviting and honest, with a small spark.
- Detail: header (back, one status, fullscreen toggle where allowed), thread (right-aligned user bubble, GitHub wake pill, Kiro prose, indented compact traces, "Kiro is working" dot-wave), Discuss in chat pill, pill composer, footer, then PR chips and expanding disclosures below the footer. (All of it has landed: PR 4, PR 5 and, for the toggle, PR 6.)
- Surfaces (spec section 7.3): inline 390px and 680px, Antigravity `aux_pane` (about 420 to 520px, full height, `hideFloatingComposer: true`), fullscreen and `global` (above 900px). Full height is `displayMode: "fullscreen"` or a fixed `containerDimensions.height` (`surfaceOf` in `surface.ts`); then `.full-height` is on the root and the card, and the log or the list takes `max(24rem, var(--fill-log))` measured by `fillHeight`, so the footer stands at the container's bottom and nothing below it takes room from the log. Not a flex fill: ext-apps measures the page with `height: max-content`, where a `flex: 1 1 0` log collapses. Wide full-height surfaces center one column at 780px. Fullscreen only through `app.requestDisplayMode()` when `hostContext.availableDisplayModes` includes it, one request at a time, silent on a refusal. `prefersBorder` is resource metadata only (`McpUiHostContext` has no border field): the server sends `false`, and the inline card draws its own `--wl-border` hairline. A change of a tool or resource metadata contract needs an ADR first (see the `adr` skill).

## Motion & Frequency Gates

- No animation on high-frequency actions: back, Refresh, Load more, row press, disclosure open or close, Unlink. No animation on the Delete confirm.
- Only `transform` and `opacity` move. Never layout properties.
- Motion that PR 5 added lives only in `@media (prefers-reduced-motion: no-preference)` blocks (the one `reduce` block cannot outrank a class selector). Values (spec section 8): live pulse 1600ms `ease-in-out` infinite; dot-wave 1200ms, dots 150ms apart; tactile press `scale(0.97)`, 90ms in and 120ms out; one-shot confirmations 180ms; the fullscreen expand 200ms `ease-out` on `#log` or `#sessions`, once, only after a press of the toggle.
- Loops (live pulse, dot-wave) run only while visible and only while the running-turn badge of `fresh.ts` is `live`. In `still` (reads on time, but quiet for 2 minutes or more, or a catch-up turn of 13.5 minutes or more) they stay still and the running text stays. In `stale` (reads late or failed) they stay still and the wording is "may be out of date".
- `:hover` only inside `@media (hover: hover) and (pointer: fine)`.
- Exactly one `@media (prefers-reduced-motion: reduce)` block, and it disables all motion.

## Safety & Stability Invariants

- SV-25: no `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `DOMParser`, `eval`, or `setAttribute` of `href`, `src`, `style` and `on*`. Session text is text.
- SV-26: the page loads and connects to nothing; under 400 KB raw and 110 KB gzipped; ASCII only.
- Keyed DOM sync (`sync` in `dom.ts`): focus and text selection survive the 3-second reads.
- `boxed` layout: nothing above `footer.foot` moves when a read changes the text. Parts that come and go stand below the footer.
- `every-button.test.ts`: every new `button` or `summary` has a `TABLE` row and a state that shows it.
- `DELETE_STILL_MS = 700` is untouched.

## Accessibility Checklist

- [ ] Text contrast at least 4.5:1 in Light and Dark.
- [ ] Visible focus ring (2px `--wl-accent`, offset 2px) on every focusable element. The composer pill draws it for its textarea (`.compose-pill:has(.compose-text:focus-visible)`), the one pair that `checkFocusRing` lets draw `outline: none` inside.
- [ ] Targets at least 44x44px on coarse pointers.
- [ ] Color is never the only cue: glyph plus word.
- [ ] Live changes announced through the one `#announce` region.
- [ ] Keyboard: Tab order follows reading order, Enter sends, Shift+Enter adds a line, the log is focusable.
- [ ] Works at 200% text and at 390px.
- [ ] `safeAreaInsets` honored.
- [ ] Reduced motion shows the end state with no loop.

## Performance & Bundle Checklist

- [ ] `page.test.ts` size test passes (under 400 KB raw, 110 KB gzipped).
- [ ] No new request, font, image, `@import` or `url(...)`.
- [ ] No layout shift during polling: `layout-shift.test.ts` (CLS under 0.05) is green.
- [ ] Animations use `transform` and `opacity` only.
- [ ] No work on a timer that the schedule in `schedule.ts` does not already pace.

## Pre-merge Checklist

- [ ] The spec section for this change was read, and spec and skills are updated in the same PR where the change alters them.
- [ ] `pnpm check` (or `mise exec -- pnpm check`) is green, run in the foreground.
- [ ] `every-button.test.ts` is green: a new button has its `TABLE` row and a state ([how](../../../docs/testing.md#the-session-view-turned-on)).
- [ ] The contact sheet was taken (`KIRO_REMOTE_SCREENSHOTS=<folder>`, `contact-sheet.test.ts`, [how](../../../docs/testing.md#the-sessions-page-in-a-browser): Light and Dark at 390px and 680px in `<folder>/contact-sheet/`) and every shot opened, and the PR says what they show.
- [ ] `design-rules.test.ts` is green (no color literal outside `:root`, tokens only, no `text-transform`, one reduced-motion block, hover gated, contrast audit).
- [ ] `ci` is green on the last commit.
