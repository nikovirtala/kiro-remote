# Session view design spec

Status: living guide. Slice 1 (this document and the two skills), slice 2 (the tokens, the type scale and the guardrails of section 9), slice 3 (the inbox list and `icons.ts`) slice 4 (the detail thread and the pill composer), slice 5 (the chips, the disclosures and the micro-motion) and slice 6 (the surfaces: inline, the Antigravity side pane and sidebar view, and full screen) have landed: all six slices are built. The screenshots in section 12 are the baseline before all of them. Last updated 2027-01-01.

This is the visual and UX guide for the MCP App sessions card. The behavior of the card (tools, reads, pacing, actions, the SV-n rules) is in [`session-views.md`](./session-views.md), and how a person uses it is in [`docs/session-view.md`](../session-view.md). Where this guide and `session-views.md` disagree about behavior, `session-views.md` wins. Where they disagree about looks, this guide wins and the code is brought to it.

Agents read the two skills first: [`kiro-remote-design`](../../.kiro/skills/kiro-remote-design/SKILL.md) and [`kiro-remote-view-component`](../../.kiro/skills/kiro-remote-view-component/SKILL.md). They summarize this document. If a skill and this document disagree, this document wins, and the skill is fixed in the same change.

Words used here: **host** is the app that shows the card (Claude, Google Antigravity, a plain MCP host). **Thread** is the log of a session's turns in the detail view. **Trace** is one tool step in the thread. **Orb** is the round status mark of a list row.

## 1. Vision and concept capsule

**Direction D1: Conversation Native x Wisteria Lily Day & Night.**

The card is a conversation, not a dashboard. A session is a thread: the person's prompt on the right, Kiro's words in plain prose on the left, tool steps as small indented traces between them, and a pill-shaped follow-up box at the bottom, the way a chat app has one. The list of sessions is an inbox: calm rows, one glance to tell which ones need the person.

The colors are those of the Wisteria Lily family ([wisteria-lily](https://github.com/nikovirtala/wisteria-lily), [wisteria-lily-kiro-crew](https://github.com/nikovirtala/wisteria-lily-kiro-crew), and the #tech palette of longplay.nikovirtala.dev). On a light host the card is **Day Lily**: cream paper, deep Noctis teal ink, wisteria purple for the one accent. On a dark host it is **Wisteria Night**: midnight teal paper, cream ink, luminous lavender for the accent. The card follows the host's light or dark theme and owns its palette, so Kiro looks the same in Claude, Antigravity and a plain host.

**Invariants** (every screen, every PR):

- One palette, defined once in `:root` (section 4). No color anywhere else.
- One accent. Purple means "you can act here" or "Kiro is live here". Nothing else is purple.
- Host fonts only: `--font-sans` for interface and prose, `--font-mono` for commands, repositories and pull request references.
- Icons are small programmatic SVGs (section 6). No images, no icon fonts.
- The thread reads as a conversation. Status is shown once per place, by a glyph and a word.
- Everything the card does for safety (section 3) is unchanged by how it looks.

**Allowed variation:**

- Density: rows and traces may be tighter at 390px and roomier in fullscreen.
- Which status glyph an orb or trace uses, as long as it comes from the shared module and has a word next to it or an accessible name.
- Copy, within the rules of section 5.
- Delight details (section 10), one per slice, each listed there.

**Prohibited normalization.** These are the shapes a card drifts toward when nobody is looking. Review rejects them:

- Generic SaaS cards: a bordered box with a shadow around every group, equal padding everywhere, a rounded rectangle inside a rounded rectangle.
- Middle-dot metadata soup: `me/tool · open · 3m · GitHub`. The baseline has one (`Linked me/tool#7 · open`). Use chips, separate lines or labeled parts.
- ALL-CAPS eyebrows and letter-spaced labels. Session titles and prose keep natural casing. No `text-transform`.
- Gradients, glows and shadows with no job. A gradient may exist only where it carries state (none is planned). Elevation is a surface color step (`--wl-surface`, `--wl-surface-hi`), not a shadow.
- Raw status words in parentheses: `(completed)`, `(failed)`, `(in progress)`, a bare `...`.
- Emoji as icons or decoration.
- Color picked per component. If a color is not a `--wl-*` token or derived from one, it does not exist.

## 2. Design principles

1. **Spend boldness in one place: the live heartbeat and the execution thread.** The list is calm. The detail view is calm until Kiro is working, and then the thread moves: the running orb pulses, "Kiro is working" waves, new traces arrive. Everything else is still, so the motion means something.
2. **Mechanical safety first.** The card has tested guarantees: it never sets HTML from data, never loads anything, keeps focus and selection through every read, never moves a button under a finger, and never lets a second press write twice. A visual change that weakens one of them is wrong however good it looks. Section 3 lists them.
3. **Words are design.** Write what happened in the active voice, in the sentence a person would say. "Kiro ran the tests. They failed." beats `Run Command (failed)`. A glyph never stands without a word or an accessible name.
4. **Calm by frequency.** A control pressed often (Refresh, back, a disclosure) gets no animation. A state that lasts (running) gets a slow loop. A rare moment (a copy confirmed, a fullscreen entered) may get a short flourish.
5. **One layout for every width.** The card works at 390px, 680px, in a full-height side pane of about 420 to 520px, and fullscreen above 900px. No fixed heights that clip in a full-height container.

## 3. Hard MCP App invariants

These come from [`session-views.md`](./session-views.md) and the tests. A design change keeps all of them. Where a number is written, a test asserts it today.

| Invariant          | Rule                                                                                                                                                                                                                                                                                                                                                    | Where it is enforced                                               |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| SV-25              | Text from a session is set as text only. No `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `DOMParser`, `createContextualFragment`, `srcdoc`, `setHTML`, `eval`, `new Function`, no string given to a timer, and no `setAttribute` of `href`, `src`, `srcdoc`, `on*` or `style`. Icons are built with `createElementNS` (section 6). | `packages/mcp/src/view/page.test.ts`                               |
| SV-26              | The page loads and connects to nothing. No `<link>`, `<img>`, `<iframe>`, `src`, `href`, `@import`, `url(...)`, `@font-face`, `fetch`, sockets or workers. The built page is plain ASCII: write `&hellip;` and `&larr;` in the template, `\u2026` in a script string, and no literal non-ASCII character.                                               | `page.test.ts`, `test/browser/session-page.test.ts`                |
| Size               | The built page is under 400 KB raw and under 110 KB gzipped.                                                                                                                                                                                                                                                                                            | `page.test.ts`                                                     |
| Keyed sync         | A list in the card is drawn with `sync` from `packages/mcp/src/view/dom.ts`, keyed by `data-key`, and updated in place with `setText` and `setClass`. Keyboard focus and text selection survive the 3-second reads.                                                                                                                                     | `render.test.ts`, `follow-up.test.ts`, browser tests               |
| Boxed layout       | While the follow-up box is offered the card has the class `boxed`: the log has a fixed height, and the title, status, footer and send button have fixed boxes, so nothing above the footer moves when a read changes the text. Anything that comes and goes stands below `footer.foot`.                                                                 | `style.css` (`.card.boxed`), `every-button.test.ts` (moved checks) |
| Every button       | Every `button` and `summary` the card draws has a row in `TABLE` of `packages/mcp/test/browser/every-button.test.ts` and a state that shows it. The test double-clicks, double-taps, holds Enter and Space, and presses 180 ms apart at 900px with a mouse and at 390px with a finger. A write happens at most once per press.                          | `every-button.test.ts`                                             |
| Delete stillness   | The destructive confirm ignores presses for `DELETE_STILL_MS = 700` after it appears (`packages/mcp/src/view/main.ts`). No restyle shortens it or animates the box so that it can be pressed sooner.                                                                                                                                                    | `delete.test.ts`, `every-button.test.ts`                           |
| Focus is not taken | A draw never moves the focus out of the card's way: `focusedIn` and `keepFocus` in `dom.ts` stay in use, and the card never takes the keyboard from the chat.                                                                                                                                                                                           | `dom.ts`, browser tests                                            |

A new look changes none of the rows. A slice that needs to change a row is a change of `session-views.md` first, and an ADR where a tool or resource metadata contract moves.

## 4. Wisteria Lily Day & Night token system

### 4.1 Tokens

All values were verified on 2026-12-31. Every hex value is an sRGB color and so in gamut (the OKLCH column is the same color, not a wider one). Ratios are WCAG 2.x contrast of the token as text or glyph on `--wl-bg` and on `--wl-surface` of the same mode. Every pair is at least 4.5:1.

**Day (light host)**

| Token               | Hex       | OKLCH                      | In sRGB | On `--wl-bg`            | On `--wl-surface` | Use                                                      |
| ------------------- | --------- | -------------------------- | ------- | ----------------------- | ----------------- | -------------------------------------------------------- |
| `--wl-bg`           | `#fef8ec` | `oklch(0.981 0.017 84.6)`  | yes     | n/a                     | n/a               | Page paper                                               |
| `--wl-surface`      | `#f9f1e1` | `oklch(0.960 0.023 84.6)`  | yes     | n/a                     | n/a               | Rows, bubbles, composer                                  |
| `--wl-surface-hi`   | `#f2e7d2` | `oklch(0.931 0.030 83.6)`  | yes     | n/a                     | n/a               | Pressed and raised surfaces                              |
| `--wl-hover`        | `#ede1ff` | `oklch(0.928 0.042 303.7)` | yes     | n/a                     | n/a               | Hover wash (fine pointers only)                          |
| `--wl-ink-strong`   | `#00444d` | `oklch(0.354 0.061 209.6)` | yes     | 10.26:1                 | 9.67:1            | Titles, the person's words                               |
| `--wl-ink`          | `#005661` | `oklch(0.415 0.072 209.7)` | yes     | 7.93:1                  | 7.47:1            | Body text, Kiro's prose                                  |
| `--wl-ink-soft`     | `#3d7279` | `oklch(0.518 0.057 206.6)` | yes     | 5.11:1                  | 4.82:1            | Secondary text, trace titles                             |
| `--wl-ink-faint`    | `#5e6c6b` | `oklch(0.519 0.017 191.4)` | yes     | 5.18:1                  | 4.88:1            | Ages, hints, idle                                        |
| `--wl-accent`       | `#8436f0` | `oklch(0.548 0.254 295.7)` | yes     | 5.27:1                  | 4.96:1            | The one accent: actions, focus, live                     |
| `--wl-accent-hover` | `#6f27d4` | `oklch(0.487 0.237 294.4)` | yes     | n/a                     | n/a               | Accent on hover or press                                 |
| `--wl-accent-ink`   | `#fef8ec` | `oklch(0.981 0.017 84.6)`  | yes     | 5.27:1 on `--wl-accent` | n/a               | Text on an accent fill                                   |
| `--wl-ok`           | `#007d49` | `oklch(0.519 0.125 156.3)` | yes     | 4.93:1                  | 4.64:1            | Completed                                                |
| `--wl-warn`         | `#9d5f13` | `oklch(0.543 0.115 64.4)`  | yes     | 4.87:1                  | 4.58:1            | Waiting for permission, stale                            |
| `--wl-bad`          | `#bb1f05` | `oklch(0.510 0.193 31.5)`  | yes     | 6.00:1                  | 5.65:1            | Failed, destructive fill and text                        |
| `--wl-bad-ink`      | `#fef8ec` | `oklch(0.981 0.017 84.6)`  | yes     | 6.00:1 on `--wl-bad`    | n/a               | Text on a destructive fill (`.btn.danger`, "Delete now") |
| `--wl-info`         | `#0071b8` | `oklch(0.533 0.139 246.8)` | yes     | 4.90:1                  | 4.61:1            | Neutral notices, the GitHub wake pill                    |
| `--wl-border`       | `#e6dac0` | `oklch(0.891 0.037 86.2)`  | yes     | n/a                     | n/a               | Hairlines (not text, not the only cue)                   |

**Night (dark host): the Day Lily teal ink inverted to midnight teal paper**

| Token               | Value                       | OKLCH                      | In sRGB | On `--wl-bg`            | On `--wl-surface` | Use                                                      |
| ------------------- | --------------------------- | -------------------------- | ------- | ----------------------- | ----------------- | -------------------------------------------------------- |
| `--wl-bg`           | `#06242a`                   | `oklch(0.241 0.036 213.5)` | yes     | n/a                     | n/a               | Page paper                                               |
| `--wl-surface`      | `#0c3138`                   | `oklch(0.291 0.043 212.6)` | yes     | n/a                     | n/a               | Rows, bubbles, composer                                  |
| `--wl-surface-hi`   | `#123e47`                   | `oklch(0.338 0.049 213.8)` | yes     | n/a                     | n/a               | Pressed and raised surfaces                              |
| `--wl-hover`        | `rgba(199, 166, 255, 0.13)` | n/a (alpha of the accent)  | yes     | n/a                     | n/a               | Hover wash (fine pointers only)                          |
| `--wl-ink-strong`   | `#fffdf7`                   | `oklch(0.994 0.008 91.5)`  | yes     | 15.96:1                 | 13.65:1           | Titles, the person's words                               |
| `--wl-ink`          | `#fef8ec`                   | `oklch(0.981 0.017 84.6)`  | yes     | 15.35:1                 | 13.13:1           | Body text, Kiro's prose                                  |
| `--wl-ink-soft`     | `#a8c5c8`                   | `oklch(0.803 0.032 204.2)` | yes     | 8.88:1                  | 7.60:1            | Secondary text, trace titles                             |
| `--wl-ink-faint`    | `#7ea0a4`                   | `oklch(0.682 0.038 205.2)` | yes     | 5.76:1                  | 4.93:1            | Ages, hints, idle                                        |
| `--wl-accent`       | `#c7a6ff`                   | `oklch(0.787 0.128 300.6)` | yes     | 7.98:1                  | 6.83:1            | The one accent: actions, focus, live                     |
| `--wl-accent-hover` | `#d6beff`                   | `oklch(0.844 0.093 301.3)` | yes     | n/a                     | n/a               | Accent on hover or press                                 |
| `--wl-accent-ink`   | `#1d0b3a`                   | `oklch(0.210 0.085 295.7)` | yes     | 8.89:1 on `--wl-accent` | n/a               | Text on an accent fill                                   |
| `--wl-ok`           | `#4ee39c`                   | `oklch(0.819 0.162 158.6)` | yes     | 9.89:1                  | 8.46:1            | Completed                                                |
| `--wl-warn`         | `#f5b942`                   | `oklch(0.821 0.147 80.7)`  | yes     | 9.20:1                  | 7.87:1            | Waiting for permission, stale                            |
| `--wl-bad`          | `#ff7b61`                   | `oklch(0.732 0.166 32.7)`  | yes     | 6.38:1                  | 5.46:1            | Failed, destructive fill and text                        |
| `--wl-bad-ink`      | `#1a0d0a`                   | `oklch(0.177 0.024 33.6)`  | yes     | 7.47:1 on `--wl-bad`    | n/a               | Text on a destructive fill (`.btn.danger`, "Delete now") |
| `--wl-info`         | `#7cc4fa`                   | `oklch(0.794 0.106 242.2)` | yes     | 8.61:1                  | 7.36:1            | Neutral notices, the GitHub wake pill                    |
| `--wl-border`       | `rgba(254, 248, 236, 0.14)` | n/a (alpha of the ink)     | yes     | n/a                     | n/a               | Hairlines (not text, not the only cue)                   |

### 4.2 How the tokens are written

- One `:root` rule holds every `--wl-*` token, each as `light-dark(<day>, <night>)`, with `color-scheme: light dark` on `:root`. The page also calls `applyDocumentTheme(ctx.theme)` (already in `main.ts`), so the host's theme chooses the half. In `@modelcontextprotocol/ext-apps` 2.2.0 that call sets `data-theme="light"|"dark"` and an inline `color-scheme` on the root element; `style.css` also has `:root[data-theme="light"]` and `:root[data-theme="dark"]` rules that set `color-scheme`, so a host that names its theme wins over the system's preference either way (`test/browser/theme.test.ts`).
- The `:root` rule is the only place a color literal may appear (hex, `rgb()`, `rgba()`, `hsl()`, `oklch()`, `color-mix` of literals, or any named color). Outside `:root` the only allowed values are `var(--wl-*)`, a semantic alias declared in `:root`, `currentColor`, `transparent`, and `color-mix(in oklab, ...)` of tokens. The system color words (`Canvas`, `CanvasText`, `LinkText`, `Highlight`) that `style.css` used as fallbacks went away in PR 2.
- Semantic aliases (`--bg`, `--text`, `--accent`, and so on) may be declared in `:root` as `var(--wl-*)` only.
- A derived color is `color-mix(in oklab, <token> N%, <token>)`. Derivations take two tokens and a percentage and nothing else. Examples: a row tint `color-mix(in oklab, var(--wl-accent) 8%, var(--wl-surface))`, a pulse halo `color-mix(in oklab, var(--wl-accent) 35%, transparent)`.
- **Text is never set on a derived color** unless the audit in section 9 passes for that pair. Text sits on `--wl-bg`, `--wl-surface`, `--wl-accent` (with `--wl-accent-ink`) or `--wl-bad` (with `--wl-bad-ink`).
- Host variables (`--color-text-primary` and friends) no longer color the card. The card reads the host for theme, fonts, spacing of safe areas and display mode, not for its palette. A host's `--font-sans` and `--font-mono` are honored with the system fallbacks the page has now.
- Borders and fills are never the only carrier of a state: a status has a glyph and a word as well.

### 4.3 One accent, and its exceptions

Purple (`--wl-accent`) is the only hue that is not a status. It marks: the primary button, the focus ring, links the person can follow, the live pulse of a running session, the user's own bubble edge, and the composer's active outline.

Four semantic status hues are the only other colors, and each carries meaning that a person must read at a glance:

| Hue         | Means                                                 | Used for                                         |
| ----------- | ----------------------------------------------------- | ------------------------------------------------ |
| `--wl-ok`   | Done well                                             | A completed trace glyph, a merged pull request   |
| `--wl-warn` | Waiting on the person, or the card may be out of date | Waiting for permission orb, "may be out of date" |
| `--wl-bad`  | Failed, or destructive                                | Failed orb and trace, Delete                     |
| `--wl-info` | Neutral information from outside the session          | The GitHub wake pill, an open pull request       |

A status hue colors a glyph, a small word or a thin edge. It never fills a large area, and never appears for decoration. Running uses the accent (the session is alive and the thing to watch), not a status hue. Idle uses `--wl-ink-faint`.

## 5. Typography and copy rules

**Type.** `--font-sans` for the interface and prose, `--font-mono` for commands, repositories (`me/tool`) and pull request references (`me/tool#7`). Titles and prose keep natural casing. No `text-transform`, no letter-spacing on labels, no weight above semibold (600).

| Role                         | Size | Weight | Face | Color                         |
| ---------------------------- | ---- | ------ | ---- | ----------------------------- |
| Session title (list, header) | 16px | 600    | sans | `--wl-ink-strong`             |
| Kiro prose, user bubble      | 14px | 400    | sans | `--wl-ink`, `--wl-ink-strong` |
| Trace title                  | 13px | 400    | sans | `--wl-ink-soft`               |
| Command, repo, PR ref        | 12px | 400    | mono | `--wl-ink-soft`               |
| Age, hint, footer            | 12px | 400    | sans | `--wl-ink-faint`              |
| Button label                 | 14px | 600    | sans | by button                     |

The scale is the `--text-*` tokens of `:root` (`--text-title` 16px, `--text-prose` and `--text-button` 14px, `--text-trace` 13px, `--text-mono`, `--text-meta` and `--text-hint` 12px); the host's `--font-text-sm-size` and `--font-text-sm-line-height` may still set the body's base where they are given. Line height is 1.4 for prose (`--leading-prose`) and 1.3 for titles (`--leading-title`).

**Numbers.** Ages, counts and pull request numbers use `font-variant-numeric: tabular-nums`, so a read that changes "4 minutes" to "5 minutes" does not move the line.

**Inputs.** On a coarse pointer every `input` and `textarea` is at least 16px, so iOS does not zoom the card.

**Voice.**

- Active voice and plain words. Say who did what: "Kiro ran the tests." "You sent a follow-up." "GitHub woke this session."
- Sentence case everywhere. No ALL CAPS, no Title Case on buttons.
- Buttons are verbs: "Send now", "Delete now", "Keep it". The words that tests and the user guide name stay unless the same change updates both.
- Tool steps: a status glyph, then the step's title, then the command in mono below it when there is one. The words `(completed)`, `(failed)`, `(in progress)` and a bare `...` are removed. The glyph has an accessible name ("completed", "failed", "running") for a screen reader, set with `aria-label` on a `role="img"` wrapper, or as visually hidden text.
- One status per place. The detail header shows the session's status once. The thread does not repeat it as a second "Running" label.
- Empty and error states say what is true and what to do next, with no blame and no exclamation marks:
  - No sessions: "No Kiro sessions yet. Ask your assistant to launch one, and it will show up here."
  - A failed read: "Could not read this session. Refresh to try again." (with the Refresh button next to it).
  - A deleted session: "This session was deleted."
- Text from a session is untrusted. It is shown as text, never styled as a link, never interpreted.

## 6. Iconography rules

- Icons are drawn by one shared module under `packages/mcp/src/view/` (`icons.ts`, created in PR 3). It exports small functions that take the `Document` and return an `SVGSVGElement`.
- Each icon is built with `doc.createElementNS("http://www.w3.org/2000/svg", ...)` and `setAttribute` for geometry only (`viewBox`, `d`, `cx`, `cy`, `r`, `width`, `height`, `fill`, `stroke`, `stroke-width`, `stroke-linecap`, `stroke-linejoin`). The namespace string is the one address the SVG standard defines; `page.test.ts` allows it by name (PR 3 added `http://www.w3.org/2000/svg` to its list of addresses that are not requests).
- Geometry is tiny and flat: `viewBox="0 0 16 16"`, drawn at 12px, 14px or 16px, strokes of 1.5 at 16px, `fill="none"` with `stroke="currentColor"` or a solid `fill="currentColor"`. The color comes from CSS `color` on the parent, so a token colors an icon and a theme change needs no icon change.
- Every icon is `aria-hidden="true"` and `focusable="false"`. The word beside it, or an `aria-label` on its wrapper, carries the meaning.
- Never: `innerHTML` or any string-to-markup call, an `<img>`, a `data:` URI, an external URL, `<use href>` to anything outside the page, an icon font, an emoji as an icon, `setAttribute("style", ...)`.
- Icons are updated in place by `sync` like any node. A status change swaps the icon's attributes or its keyed child, and does not rebuild the row.
- Set: spark, shield, cross, spinner and dot exist (PR 3, the list); check (a completed trace), chevron (pointing left, for Back) and branch (the GitHub wake pill) came with PR 4. PR 5 reuses check, chevron (turned, for the disclosures) and branch, and adds cross to the chips' states. PR 6 adds expand (two diagonal arrows pointing out to opposite corners) and collapse (two pointing in), the two glyphs of the fullscreen toggle, swapped in place through `dataset.icon`. A pulse is a ring of CSS on the spark's orb, not an icon. A new icon needs a status or an action that a word cannot carry alone.

## 7. View anatomy

The card is one `main#card` with a header, a body that is either the list or the thread, the composer, the footer, and the parts below the footer. Section 3 fixes what may move.

### 7.1 Session list (PR 3)

An inbox. Each row is one session, tall enough for a thumb (at least 44px on coarse pointers), separated by a hairline (`--wl-border`) and not by a boxed card.

- **Row layout:** a 32px orb at the left, then the title (16px, 600, natural casing, clamped to two lines with `-webkit-line-clamp: 2`; a list row is a `button`, so it has no More disclosure, and opening the session shows the whole title through the detail header's `#title-more`), then a second line with repositories in mono and the age in `--wl-ink-faint` (tabular-nums). Parts are separate elements with gaps, not joined by dots.
- **Orbs (32px circle, glyph 16px):** Running is a spark on an accent tint with a slow pulse ring; Waiting for permission is a shield on a `--wl-warn` tint; Failed is a cross on a `--wl-bad` tint; Starting is a spinner glyph on a neutral surface; Idle is a small dot on `--wl-surface`. The orb never stands alone: the status word (Running, Waiting for permission, Failed, Starting, Idle) is in the row, as text.
- **Urgency:** rows that need a person (Waiting for permission, Failed) sort their meaning by color and weight, not by moving: a 3px edge of the status hue at the row's start and the status word in `--wl-ink-strong`. Running rows have the accent orb and no edge. Idle rows are quiet: a faint orb and a faint status word, with the title unchanged so that rows stay easy to scan. The list order is the server's (newest first) and the design never reorders it.
- **Row states:** hover wash (`--wl-surface`, the step that every row text and status color is audited on; Day `--wl-hover` drops several of them under 4.5:1, as PR #121 found) under `@media (hover: hover) and (pointer: fine)` only; pressed is `--wl-surface-hi`; focus is the accent ring (section 9).
- **Footer:** "Load more" and Refresh keep their place and words.
- **Empty state:** the sentence from section 5, a small spark glyph, and no illustration. It is inviting and honest: it says how a session starts.
- **Loading and error:** the existing notices, restyled as text on `--wl-bg` with a 3px start edge in the text's color and no box: `--wl-info` for what is only said (loading, stopped for quiet), `--wl-warn` while a failed read is tried again, and `--wl-bad` for hard failures (stopped after failures, not found, deleted).

### 7.2 Session detail (PR 4 and PR 5 done)

Top to bottom:

1. **Header:** a back button ("All sessions", with a chevron glyph) when the card was opened from the list, the title, and a single status (glyph and word, once). On hosts that list full screen, a fullscreen toggle (`#fullscreen`) sits at the end of the header's first row (PR 6, done). The title keeps its two-line cut and More disclosure.
2. **Thread** (the `#log`, `role="log"`): in time order.
   - The person's prompt is a right-aligned bubble on `--wl-surface`, with a 2px `--wl-accent` edge at its end, text in `--wl-ink-strong`, max width 85%. The bubble is the `.asked` element; "You" stays in the page as visually hidden text (`.who.person.sr-only`) so that a screen reader and the name of a focused turn keep it. A follow-up that is not yet a turn (`.follow`) is drawn on the same side with the same edge (`--wl-bad` when it failed).
   - A turn that GitHub started shows a **GitHub wake pill** instead of a user bubble: a small rounded pill with a branch glyph, "GitHub woke this session", in `--wl-info` on `--wl-bg` with a hairline of the same hue. What was asked stands below it as quiet `--wl-ink-soft` text.
   - Kiro's text is plain prose at the left, no bubble, no avatar, `--wl-ink`. This is where the voice of section 5 matters most.
   - A **trace** is one tool step, indented under the prose that led to it: a 16px status glyph (check in `--wl-ok`, cross in `--wl-bad`, spinner in `--wl-accent` while it runs, dot for any other status), the title in `--wl-ink-soft`, and the command in mono on the next line. The glyph's wrapper has `role="img"` and an `aria-label` ("completed", "failed", "running", or the status with spaces). Traces are compact: one line of title, up to two of command, no box, indented 12px under the prose.
   - **Kiro is working:** the last line of a running turn (after its rows) follows the running-turn badge of `fresh.ts` (`session-views.md` section 5.4). In `live` (reads on time and the turn active) it is "Kiro is working" in `--wl-accent`, with a three-dot wave (section 8; the dots are `aria-hidden`). In `still` (reads on time, but no new row for 2 minutes, or a catch-up turn of 13.5 minutes or more) it keeps "Kiro is working" and the dots do not move. In `stale` (reads late or failed) the line says "Running, may be out of date" and the dots do not move.
   - **Discuss in chat** is a small pill button after the last text of an ended turn, as today, with its words unchanged.
3. **Composer** (`boxed`): a rounded pill (20px corners, `--wl-surface`) with the textarea inside on its first row and the send button at the end of its second row, at every width. The host opens a frame wider than the card and then sizes it, so a pill whose button wrapped only when narrow changed its height at that moment: layout shift of 0.097 at 390px was measured, and 0.016 after the button was given its own row. Placeholder-free (the label "Follow-up for Kiro" stays as a real `label`, visible or visually hidden), the hint line under it, the send button's words unchanged ("Send now", "Send after the running turn", "Send after the queued prompts"). The pill's outline turns `--wl-accent` (2px, offset 2px, and its border) while the textarea has `:focus-visible`; the textarea draws none of its own, which `checkFocusRing` allows for that one pair only. The textarea grows to its existing limit; the pill's height does not change the boxed footprint above it.
4. **Footer** (`footer.foot`): "Read just now" and Refresh, unchanged in place.
5. **Below the footer** (PR 5): pull requests are compact chips in a wrapping row (`#pulls`, `gap: 6px`). A chip (`.pull`) is on `--wl-surface` with a 1px `--wl-border` hairline and 12px corners: "Linked" or "Waiting for" in `--wl-ink-faint`, the ref (`me/tool#7`) in mono as a link in `--wl-accent`, and for a link its state: a 14px glyph (branch in `--wl-info` for `open`, check in `--wl-ok` for `merged`, cross in `--wl-ink-faint` for `closed`, none for `unknown` or a word the page does not know) and the state word as text. There is no middle dot. The state slot keeps the room of glyph and "merged" and the height of a line, also when empty, so a state that changes moves no chip. Unlink and Stop waiting are small pills (32px high, 44px on a coarse pointer) with no animation. A chip that has left the record keeps its box, unseen, with its words over it. "Link or wait for a pull request" and "Delete this session" are one component: full-width bordered `details` on `--wl-surface` that open downward, the Delete one last and quieter (`--wl-ink-soft`, the first in `--wl-ink-strong`), each with a trailing chevron (`.disclosure-chevron`, the Back chevron turned to point right when closed and down when open at once, with no transition) and no browser triangle. Because they stand below the footer, nothing above moves when they open.

Detail states that stay as today: failed, deleted and being-deleted sessions have no composer; a deleted session shows its title and "This session was deleted."

### 7.3 Multi-surface rules (PR 6, done)

The same card runs in four places. Layout rules apply to all of them without a mode switch beyond the ones named here.

| Surface                             | Width              | Height                  | Notes                                                                                                                                                              |
| ----------------------------------- | ------------------ | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Inline, phone                       | 390px              | Content, host-capped    | The baseline for every layout. Coarse pointer rules apply.                                                                                                         |
| Inline, desktop                     | 680px              | Content, host-capped    | Same layout, wider measure. Thread text is capped at about 70ch so lines stay readable.                                                                            |
| Antigravity `aux_pane`              | about 420 to 520px | Full height of the pane | The entrypoint `com.google.antigravity/ui` with `aux_pane` and `hideFloatingComposer: true`. The thread fills the height; the card's own composer is the only one. |
| Fullscreen, or Antigravity `global` | above 900px        | Full height of the host | `app.requestDisplayMode({ mode: "fullscreen" })` when `hostContext.availableDisplayModes` includes it. A toggle in the header.                                     |

Rules:

- No fixed pixel heights that clip in a full-height container. Inline, the log in `boxed` is 24rem and the frame grows with the card, as before. In a full-height surface (`.full-height` on the root and the card) the log, or the list, takes `max(24rem, var(--fill-log))` (`max(28rem, var(--fill-list))`): `fillHeight` in `render.ts` measures the room that the parts above the footer leave, so that the footer stands at the container's bottom, and never gives the log less than it has inline. The parts below the footer (pull requests, Delete) take none of that room, so opening one moves nothing above the footer, and a container shorter than the card scrolls as the inline card does. A log that followed its end keeps following it when its height changes. `multi-surface.test.ts` proves it at each surface (CLS under 0.05 while a running session is followed in the side pane and full screen, and inline with the toggle).
- Why not a flex fill (`flex: 1 1 0; min-height: 0`): ext-apps 2.2.0 measures the page for `ui/notifications/size-changed` with `html { height: max-content }`, where such a log collapses to its minimum, and a host whose frame follows that size shrinks the frame around it (the Inspector did: 270 pixels for 550). A flex fill also lets a panel that opens below the footer take room from the log and move the footer.
- The surface is read from the host context (`surface.ts`): full height when `displayMode` is `"fullscreen"` or `containerDimensions` has a fixed `height` (the side pane, the sidebar view, and also the Inspector's inline column of 332 by 550, where the floor of 24rem keeps the inline layout). A context with `maxHeight` only, or none, is inline.
- `hostContext.safeAreaInsets` is applied on every surface (it already is, through `--safe-*`).
- Border: in @modelcontextprotocol/ext-apps 2.2.0, `prefersBorder` is a field of `McpUiResourceMeta` only (`_meta.ui.prefersBorder` of the resource's content item: `true` asks the host for a border and background, `false` for none, omitted leaves it to the host). `McpUiHostContext` has no border field, so the card cannot know what the host drew. The server sends `prefersBorder: false` for `ui://kiro-remote/sessions.html`, and the inline card draws its own 1px `--wl-border` hairline inside its box (`box-shadow: inset`, so no layout changes). Full-height surfaces draw none: the pane or window is the frame.
- The fullscreen toggle (`#fullscreen`) appears only when `availableDisplayModes` includes `"fullscreen"`, or when the card is full screen and `"inline"` is listed. A press calls `app.requestDisplayMode({ mode })` once: while a request is out a press is ignored, and a key held down sends one. The card follows the mode in the host's answer, and the next `displayMode` of the host context wins over it. If the host refuses (answers with the mode the card is in) or fails, the card stays where it is and says nothing. Its label is "Expand to full screen" or "Exit full screen", with `aria-pressed`; 32px at least, 44 by 44 on a coarse pointer.
- The header is a grid while the toggle is shown: the back button, the title and the status line in the first column, the toggle in the second column of the first row. The title keeps its two lines (`2lh`).
- `kiro_show_sessions` carries `_meta["com.google.antigravity/ui"] = { entrypoints: [{ type: "aux_pane", title: "Kiro sessions", hideFloatingComposer: true }, { type: "global", title: "Kiro sessions" }] }`. A host that does not know the key ignores it. `hideFloatingComposer: true` asks Antigravity to hide its floating composer, so the card's own follow-up box is the only one on screen. The metadata is proposed in ADR `c0zam4ng`.
- In the sidebar view (`global`) a host that declares neither `message` nor `updateModelContext` gets no Discuss in chat and no note for the model, as everywhere (SV-22).
- Wide full-height surfaces (`@media (min-width: 900px)`) center the one column at `max-width: 780px` with the rest as gutters; prose stays capped at 70ch. They add no columns, panels or a second layout.

## 8. Motion and frequency-gate rules

**The gate.** Motion is allowed in proportion to how rare the thing is.

| Frequency                                                                                              | Motion                                              |
| ------------------------------------------------------------------------------------------------------ | --------------------------------------------------- |
| Pressed many times a session: back, Refresh, Load more, a row, a disclosure opening or closing, Unlink | None. State changes at once.                        |
| Lasts while it is true: a running session, "Kiro is working"                                           | A slow loop, only while visible and only while true |
| Rare: a copy or queue confirmation, entering fullscreen                                                | One short flourish                                  |

**Rules.**

- Only `transform` and `opacity` are animated or transitioned. Never `width`, `height`, `top`, `left`, `margin`, `padding`, `box-shadow`, `filter` or `background` (a pulse is a pseudo-element's scale and opacity). Nothing may change layout, so CLS stays under the target of section 9.
- No animation on open or close of a `details`. A disclosure shows or hides at once, so a held Enter or a double tap cannot catch it mid-way.
- Nothing animates the Delete confirm. `DELETE_STILL_MS = 700` is a stillness the person can feel, not a fade.
- Loops stop when the card is off screen or `document.visibilityState` is hidden, and when the turn's badge is not `live`: `still` (quiet for 2 minutes or more, or long, 13.5 minutes or more, with reads on time) keeps the running text with no pulse and no wave, and `stale` (reads late or failed) is still too and says "may be out of date" (`session-views.md` section 5.4, `fresh.ts`).
- Hover effects exist only inside `@media (hover: hover) and (pointer: fine)`. A touch screen never shows a hover state stuck after a tap.
- Exactly one `@media (prefers-reduced-motion: reduce)` block in `style.css` disables every animation and transition (`animation: none` and `transition: none` on the elements, and the end state shown). Loops live in `@media (prefers-reduced-motion: no-preference)` or are switched off by that one block. `style.css` has the pulse (1.6s) in a `no-preference` block and, since PR 2, one `reduce` block at its end that sets `animation: none` and `transition: none` on every element.

**Exact values.**

| Motion                             | Property                                                | Duration, curve                                                             | Notes                                                                                                       |
| ---------------------------------- | ------------------------------------------------------- | --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Live pulse (orb ring, running dot) | `transform: scale(1 to 1.6)`, `opacity: 0.6 to 0`       | 1600ms, `ease-in-out`, infinite                                             | Matches the pulse that exists today (1.6s). A ring pseudo-element, not the orb itself.                      |
| Dot-wave ("Kiro is working")       | `transform: translateY(0 to -3px)`, `opacity: 0.4 to 1` | 1200ms per cycle, `ease-in-out`, infinite; the three dots start 150ms apart | Three 4px dots. Runs only while the badge is `live`; still in `still` and `stale`.                          |
| Tactile press (PR 5, done)         | `transform: scale(0.97)`                                | 90ms in, 120ms out, `ease-out`                                              | On primary and pill buttons only, and only while pressed (`:active`). Not on rows, Refresh or disclosures.  |
| Confirmation flourish (PR 5, done) | `transform: scale(0.9 to 1)`, `opacity: 0 to 1`         | 180ms, `cubic-bezier(0.2, 0.8, 0.2, 1)`, once                               | On a check glyph that replaces a label for 1.2s. The label's box does not change (grid-stacked, section 3). |
| Fullscreen expand (PR 6, done)     | `transform: scale(0.98 to 1)`, `opacity: 0.8 to 1`      | 200ms, `ease-out`, once, on `#log` or `#sessions`                           | Only after a press of the toggle; a host that opens the card full screen by itself gets none.               |

PR 5 builds both inside `@media (prefers-reduced-motion: no-preference)` blocks, because the one `reduce` block sets `animation: none` and `transition: none` on `*`, which a class selector outranks. Reduced motion then shows the check at once and presses nothing. The press applies to `.btn.primary`, `#compose-copy`, `.discuss .btn` and `.jump`, never to rows, Refresh, Back, Load more, Unlink, the disclosure lines or Delete now. The check (`.confirm-glyph`, 1.2 seconds, `aria-hidden`) stands in the grid cell of `#compose-send` over its hidden label when a send is accepted, and after the word in the label of `#compose-copy` after "Copied" (not after "Selected", and not on the Copy button of a kept follow-up in the log, which has no label cell). Typing, a new send or leaving the session takes it away. The box of the button and its text do not change.

Anything that is not in this table has no motion.

## 9. Accessibility, performance and CI guardrails

**Allow-list rules.** Each is an automated test, `packages/mcp/src/view/design-rules.test.ts`, over the checkers of `packages/mcp/src/view/design-rules.ts`: it reads `style.css`, the template and the sources, and fails with the offending line. Each checker is also run on a snippet that breaks its rule, so a rule that stops working fails the test. A later slice calls the same checkers on its new files.

| Rule                     | Assertion                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Raw-color ban            | No `#hex`, `rgb(`, `rgba(`, `hsl(`, `hwb(`, `lab(`, `lch(`, `oklab(`, `oklch(` or named color (other than `transparent`, `currentColor`) in `style.css`, `template.html` or any source in `src/view/` outside the single `:root` rule.                                                                                                                                                                                         |
| Token-only color         | Every `color`, `background`, `border-color`, `outline-color`, `fill` and `stroke` value resolves to `var(--wl-*)`, a semantic alias in `:root`, `currentColor`, `transparent`, or a `color-mix(in oklab, ...)` of tokens.                                                                                                                                                                                                      |
| No inline style          | No `style=` attribute in `template.html`, no `setAttribute("style", ...)`, and no color or other visual inline style. Allowed: `style.setProperty("--name", ...)` for non-color custom properties (`--safe-*` in `main.ts`, `--send-longest` in `render.ts`), and two existing layout-measurement writes in `render.ts`: `log.style.paddingBottom` (in `keepLogHeight`) and `box.style.height` (in `growBox`). PR 2 kept them. |
| One reduced-motion block | `style.css` contains exactly one `@media (prefers-reduced-motion: reduce)`.                                                                                                                                                                                                                                                                                                                                                    |
| Only GPU properties move | Every `transition-property` and every property in a `@keyframes` rule is `transform` or `opacity`.                                                                                                                                                                                                                                                                                                                             |
| Hover gated              | Every `:hover` selector sits inside `@media (hover: hover) and (pointer: fine)`.                                                                                                                                                                                                                                                                                                                                               |
| No text transform        | No `text-transform`, no `letter-spacing` above 0, and no weight above 600 (`bold` and `bolder` too).                                                                                                                                                                                                                                                                                                                           |
| Icons                    | No `<svg` in the template and no string of SVG markup in sources: SVG exists only through the shared module's `createElementNS`. Each icon has `aria-hidden="true"`.                                                                                                                                                                                                                                                           |
| Size                     | The built page stays under 400 KB raw and 110 KB gzipped (as today). `style.css` has a budget of 40 KB raw (33,946 bytes after PR 6) so the token layer cannot bloat it.                                                                                                                                                                                                                                                       |
| ASCII                    | The built page is plain ASCII (as today).                                                                                                                                                                                                                                                                                                                                                                                      |

**Contrast audit.** `design-rules.test.ts` reads the tokens from the `:root` rule of `style.css`, checks every value against `EXPECTED_TOKENS` in `packages/mcp/src/view/design-rules.ts`, and computes the WCAG ratio of every text token on `--wl-bg` and `--wl-surface` in both modes, and of `--wl-accent-ink` on `--wl-accent` and `--wl-bad-ink` on `--wl-bad`, and fails under 4.5:1. It also covers the pairs the card draws beyond the table: `--wl-ink-strong` on `--wl-hover` (a hovered button) and `--wl-accent-ink` on `--wl-accent-hover`. `EXPECTED_TOKENS` is the locked copy of the two tables of section 4.1 (values and ratios, to two places). No test reads this file: a file in `docs/` is a document, and a pull request that changes only documents skips the tests ([documents and records](../testing.md#documents-and-records)). A change to a token updates section 4.1, `EXPECTED_TOKENS` and `style.css` in the same PR.

**Layout stability.** Cumulative layout shift stays under 0.05 during live polling: the browser test `packages/mcp/test/browser/layout-shift.test.ts` opens a running session, lets the fixture server deliver steps for 30 seconds of fake clock time, and reads `layout-shift` entries (without recent input), at 390px and 680px in Light and Dark. A case that pushes the card down by hand proves it can fail. The boxed layout is what makes this hold (0.005 measured after PR 2).

**Touch and keyboard.**

- Every control has a target of at least 44x44px on `@media (pointer: coarse)` (the existing `title-more-summary` rule is the pattern), and at least 32px high on a fine pointer.
- A visible focus ring on every focusable element: `outline: 2px solid var(--wl-accent)` with `outline-offset: 2px`, never removed. There are two exceptions. A row of the session list (`.srow`) sits inside a list that scrolls: its ring is drawn 2px inside it (`outline-offset: -2px`), since one outside would be cut by the list's overflow. The composer's textarea (`.compose-text:focus-visible`) draws `outline: none`, and only while `.compose-pill:has(.compose-text:focus-visible)` draws `outline: 2px solid var(--wl-accent)` with `outline-offset: 2px` at the top level of the style sheet, so the ring is drawn once, around the pill (`checkFocusRing` allows that one pair and nothing else, and not `:focus-within`). Where the accent is too close to the surface the audit covers it (accent is at least 4.96:1 on both surfaces in both modes).
- Tab order follows reading order. The log is reachable by keyboard (it has `tabindex="0"`). Enter sends and Shift+Enter adds a line in the composer, as today.
- Live announcements go through the one `#announce` element (`role="status"`, `aria-live="polite"`). Do not add a second live region for the same event.
- `safeAreaInsets` from the host are applied to the body padding on every surface.
- Text can be scaled to 200% without loss: no fixed heights on text, `overflow-wrap: anywhere` stays.
- Color is never the only cue (section 4.2). Glyphs carry names.

**Contact sheet.** `packages/mcp/test/browser/contact-sheet.test.ts` runs under `KIRO_REMOTE_SCREENSHOTS=<folder>` ([how](../testing.md#the-sessions-page-in-a-browser)) and writes `<folder>/contact-sheet/`: the list, a running session, an ended turn, a failed session, the empty list, and the pull request and Delete disclosures open (`list`, `running`, `ended`, `pulls`, `delete`, `failed`, `empty`), each in Light and Dark, at 390px and 680px, with the fake clock, reduced motion and the fixture server, so the sheet is the same on every run (28 PNGs named `<state>-<light|dark>-<390|680>.png`, an `index.html` and one labelled `contact-sheet.png`). Every PR that changes the look opens the sheet and says what it saw.

## 10. Delight details

Small, tasteful, each tied to one PR. Nothing else is added without being listed here.

| Detail                                                                                                                                       | PR  |
| -------------------------------------------------------------------------------------------------------------------------------------------- | --- |
| Wisteria Day/Night inversion: the same tokens, the same layout, cream paper by day and midnight teal by night, switching with the host theme | 2   |
| Live orb ripple: a running session's orb has a slow ring, so a glance down the list shows what is alive                                      | 3   |
| "Kiro is working" dot-wave at the end of the thread, and the composer pill's outline lighting up when focused                                | 4   |
| Tactile copy and queue confirmation: the label gives way to a check for a moment, in the same box                                            | 5   |
| Seamless fullscreen expand: the thread grows into the space and the toggle's glyph turns                                                     | 6   |

## 11. PR roadmap

| PR  | Slice                                         | State       | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| --- | --------------------------------------------- | ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Design spec and project skills                | Done (#120) | This guide, `docs/design/README.md`, the two skills, and `AGENTS.md`. No code.                                                                                                                                                                                                                                                                                                                                                                            |
| 2   | Tokens, typography and CI guardrails          | Done (#121) | The `:root` token layer (section 4), the type scale, and the tests of section 9: `packages/mcp/src/view/design-rules.test.ts` (raw-color ban, token-only color, focus ring, inline styles, one reduced-motion block, GPU-only motion, hover gate, type, icons, 40 KB budget, contrast audit), `test/browser/layout-shift.test.ts` (CLS), `test/browser/theme.test.ts` (host theme) and `test/browser/contact-sheet.test.ts`. `style.css` is 21,230 bytes. |
| 3   | Session list redesign                         | Done        | Inbox rows, 32px orbs, urgency, empty state, and the shared `icons.ts`. `style.css` is 24,683 bytes.                                                                                                                                                                                                                                                                                                                                                      |
| 4   | Session detail, live thread and pill composer | Done        | User bubble, GitHub wake pill, prose, compact traces with glyphs, "Kiro is working", pill composer, and the `check`, `chevron` and `branch` icons. Keeps `boxed` and keyed sync. `style.css` is 27,671 bytes.                                                                                                                                                                                                                                             |
| 5   | Secondary controls and micro-motion           | Done        | PR chips with state glyphs, matching expanding disclosures for pull requests and Delete with chevrons, tactile press and the check confirmations. Keeps 100% of `every-button.test.ts` and `DELETE_STILL_MS = 700`. `style.css` is 31,393 bytes.                                                                                                                                                                                                          |
| 6   | Multi-surface MCP App                         | Done        | The fullscreen toggle (`app.requestDisplayMode`), the full-height layout of the side pane, the sidebar view and full screen, `prefersBorder: false` with the card's own inline hairline, the Antigravity `aux_pane` and `global` entrypoints, the expand and collapse icons, and the proposed ADR `c0zam4ng`. `style.css` is 33,946 bytes.                                                                                                                |

Each slice updates this guide, and the skills, in the same pull request. A slice that has landed is marked here, and the "planned" notes in the skills are removed.

## 12. Baseline evidence

The baseline is the card as of `29a80cb`, in the screenshots of the user guide. They were opened and read for this audit.

### List: [`session-view-list.png`](../images/session-view-list.png)

![The list of sessions as it is today](../images/session-view-list.png)

What it shows: the heading "Kiro sessions" in bold black; one bordered, rounded box holding the six rows, with hairlines between them; each row has a bold title, then the status as colored text (amber "Running", "Waiting for permission" and "Starting", red "Failed", grey "Idle"), then repositories and "Updated ..." ages on the same line, wrapping when long; a long title cut with an ellipsis; "Read just now" at the left and a Refresh button at the right, both outside the box. The colors are the browser defaults and the host's greys.

| Finding                                                                                       | Fixed in |
| --------------------------------------------------------------------------------------------- | -------- |
| No palette of its own: black on white, and amber, red and grey come from host fallbacks       | 2        |
| Status is a colored word only, so rows look alike and nothing says which one needs the person | 3        |
| Metadata (repositories, age) runs on as one line of grey text and wraps unevenly              | 3        |
| "Running" and "Starting" share the same amber, so live and waiting do not differ              | 2, 3     |
| One bordered box around all rows reads as a table, not an inbox                               | 3        |
| No empty state is shown                                                                       | 3        |

### Detail: [`session-view-running.png`](../images/session-view-running.png)

![A running session as it is today](../images/session-view-running.png)

What it shows: the title and, on its own line, "Running" with the repository; a large bordered log box, mostly empty, whose first line has "You" in bold, the prompt in grey, and a second "Running" with a pale dot at the right; tool steps as small bullets with the raw words "Fetch notes (completed)", "Run Command (failed)" in red and "... Run Command (in progress)", each with the command in mono below; Kiro's text with a thin bar at its left; then the label "Follow-up for Kiro", a plain text box, a hint line, a right-aligned grey "Send after the running turn" button that is disabled (`aria-disabled="true"`) because the box is empty; "Read just now" and Refresh; then "Link or wait for a pull request" as a blue link with a triangle, "Linked me/tool#7 · open" and "Waiting for me/tool#8" with an Unlink and a Stop waiting button, and "Delete this session" as a grey line with a triangle.

| Finding                                                                                                                                                                     | Fixed in |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| Status appears twice ("Running" in the header and in the log)                                                                                                               | 4        |
| The person's prompt is a grey line beside a bold "You", not a message                                                                                                       | 4        |
| Steps read as logs: `(completed)`, `(failed)`, `(in progress)` and `...` as text                                                                                            | 4        |
| Kiro's words are marked only by a thin bar, and nothing says Kiro is working                                                                                                | 4        |
| The follow-up is a plain box and a grey right-aligned button, disabled while the box is empty, with no cue that says why or what changes when text is typed                 | 4        |
| Pull requests use a middle dot (`Linked me/tool#7 · open`) and stand as separate rows with wide buttons                                                                     | 5        |
| "Link or wait for a pull request" is a blue link with a browser triangle and "Delete this session" is grey, so the two disclosures do not match each other or anything else | 5        |
| Blue links and grey, amber and red text are unrelated to each other                                                                                                         | 2        |
| The log box is a fixed height with large empty space at 420px wide                                                                                                          | 4, 6     |

## 13. Decisions

Recorded 2026-12-31. They are the owner's decisions; this PR writes them down.

1. **D1: Conversation Native anatomy with full Wisteria Lily Day & Night colors.** The detail view is a thread and the list is an inbox. Host sans-serif (`--font-sans`) for interface and prose, host monospace (`--font-mono`) for commands, repositories and pull request references. No lowercase or uppercase heading transform: titles and prose keep natural casing.
2. **Wisteria Lily Day & Night owns the palette.** The card honors the host's light or dark theme through `applyDocumentTheme(ctx.theme)` and `light-dark(...)`, and owns surface, ink and accent, so Kiro has one identity in Claude, Antigravity and plain hosts. The token table of section 4 is the verified one; all text pairs are at least 4.5:1 on both surfaces. Sources: [wisteria-lily](https://github.com/nikovirtala/wisteria-lily), [wisteria-lily-kiro-crew](https://github.com/nikovirtala/wisteria-lily-kiro-crew), and the #tech palette of longplay.nikovirtala.dev.
3. **Programmatic inline SVGs are allowed.** Tiny geometric icons (12 to 16px, `viewBox="0 0 16 16"`, `aria-hidden="true"`) built with `document.createElementNS` in one shared module under `packages/mcp/src/view/`. Never `innerHTML`, external image URLs or `data:` URIs, which keeps SV-25 and SV-26 intact.
4. **Host fonts.** No bundled font, which SV-26 forbids and the size budget does not allow.
5. **PR 6 includes multiple surfaces:** fullscreen through `app.requestDisplayMode()` when `hostContext.availableDisplayModes` allows it, `prefersBorder` tuning, and the Antigravity `com.google.antigravity/ui` entrypoints (`aux_pane` with `hideFloatingComposer: true`, and `global`). Sources: the MCP Apps [specification](https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx) and Antigravity's `com.google.antigravity/ui` entrypoint documentation (PR 6 pinned the shape in section 7.3 and ADR `c0zam4ng`; the Antigravity documentation itself was not read again there, so the owner checks it in Antigravity). In ext-apps 2.2.0, `prefersBorder` is on the resource's `_meta.ui` only, and `McpUiHostContext` has `displayMode`, `availableDisplayModes`, `containerDimensions` (a fixed `height` or a `maxHeight`) and `safeAreaInsets`.
6. **A living guide, not an ADR.** See section 14.
7. **Defaults chosen in this document, not by the owner**, and so easy to change in review: the type scale (section 5), the motion durations and curves (section 8), the 3px urgency edge and 85% bubble width (section 7), the 40 KB `style.css` budget (section 9), and which status hue marks each state (section 4.3). Each is a number or a mapping, and changing one changes this guide only.

## 14. Why this is not an ADR

An ADR records a decision about architecture that must stay true until another ADR replaces it, and is accepted by a person on the pull request ([`AGENTS.md`](../../AGENTS.md)). This guide records how the card looks, which changes with each slice and should be edited freely by the pull request that changes the look. Putting it in an ADR would make every restyle a superseding decision.

The decisions that are architectural stay where they are: the protocol and behavior of the card in [`session-views.md`](./session-views.md) and its ADRs (`0jaze08b`, `jw5szs68`, `87hbtf98`, `2mzcny6z`). PR 6 changed the tool and resource metadata, and proposed ADR `c0zam4ng` for it. This guide itself changes no architecture.
