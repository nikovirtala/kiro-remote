# How to follow and steer Kiro sessions from the conversation

When your assistant supports [MCP Apps](https://modelcontextprotocol.io/extensions/apps/overview),
kiro-remote can show your Kiro sessions as a live card inside the conversation. This guide shows
how to open the card and what you can do from it: follow a running turn, send a follow-up, link or
wait for a pull request, hand a turn back to the model, and delete a session. None of it spends a
model turn or passes through the model's words.

![A running session in the card: its steps, the follow-up box and the pull request line](./images/session-view-running.png)

## Before you start

- **A connected assistant.** kiro-remote is deployed and your assistant is connected to it, over
  `<host>/mcp` or the stdio `kiro-remote mcp` command ([Using the MCP server](./mcp.md)).
- **A client that supports MCP Apps.** Examples include Claude (desktop and iOS) and Google
  Antigravity; the [MCP client matrix](https://modelcontextprotocol.io/extensions/client-matrix)
  tracks other hosts.
- **A recent protocol over `/mcp`.** A client that speaks the 2026-07-28 protocol gets the card
  over both transports. A 2025-era client gets it only over stdio, because `/mcp` cannot see what
  it declared ([who gets the card](./mcp.md#the-session-view-two-more-tools-for-clients-with-mcp-apps)).

To check, look for a tool called `kiro_show_sessions` in the assistant's list of kiro-remote tools.
If it is not there, the assistant was not offered the card.

## 1. Open the card

Ask for it in plain words:

> Show my Kiro sessions.

> Show Kiro session `<session id>`.

The model calls `kiro_show_sessions`. Without a session id the card shows your sessions, newest
first, with **Load more** at the bottom. With one it opens that session. Choose a session in the
list to open it, and **All sessions** (the button with a back chevron at the top) to go back.

![The list of sessions](./images/session-view-list.png)

Where the host can show the card full screen (it lists the mode), the header has a button with two
arrows at its right end: **Expand to full screen**, and **Exit full screen** to come back. The host
decides; if it says no, the card stays where it is. Full screen, and in a side pane of the host's
own height, the log fills the height, and on a wide screen the card stays one column in the middle.

In Antigravity the card can also open from the **+** menu of the side pane (**Kiro sessions**, with
Antigravity's own floating prompt box hidden, so the card's box is the only one) and as a view of
its own in the sidebar. Other hosts ignore these entry points.

## 2. Follow a turn

An open session reads as a conversation. The header has the title and the session's status once,
as a glyph and a word. Your prompt is a bubble at the right. Kiro's words are plain text at the left,
and each tool step is a small line under them with a check (completed), a cross (failed) or a ring
(running) in front of its title and the command below it in monospace. A running turn ends with
three moving dots and **Kiro is working**; when the card cannot vouch for what it shows, that line
says **Running, may be out of date** and the dots stand still. The card keeps reading by itself:
every 3 seconds while a turn runs or a prompt waits, every 30 seconds when the session is at rest,
and less often when nothing has changed for a while. A turn that GitHub started shows a small pill with a branch
glyph, **GitHub woke this session**, instead of a bubble, even if it began and ended between two reads.

The card stops reading while it is scrolled out of sight, after an hour in which nothing changed and
nobody touched it, and after two failed reads. **Refresh** reads at once and starts it again. A
session with more history than one read holds says **Earlier activity is in Kiro Web.**

## 3. Send a follow-up

Type in **Follow-up for Kiro** below the log, in the rounded box that lights up while you type, and press the send button at its end (**Send now**, or **Send
after the running turn** / **Send after the queued prompts** while Kiro is busy; on a keyboard,
Enter sends and Shift+Enter adds a line). The text goes to Kiro word for word. If a turn is running,
the follow-up waits in the session's queue and starts when the turn ends.

The box is not offered on a session that failed, is deleted or is being deleted. If an answer is
lost on the way, the card says the follow-up is not confirmed and offers **Try again**, which reuses
the same idempotency key, so the prompt is sent at most once, or **Discard**.

## 4. Link or wait for a pull request

This part appears only when [GitHub wake](./github.md) is on in your deployment.

1. Open **Link or wait for a pull request** below the footer.
2. Enter `owner/repo#7` or a `https://github.com/…/pull/7` address. The line under the field says
   how it reads what you typed.
3. Choose one:
   - **Link pull request** when the session's work is in that pull request. Its reviews, checks,
     comments and merge wake the session ([what wakes a session](./github.md#what-wakes-a-session)).
   - **Wait for pull request** when the session depends on a pull request it does not own. The
     session is woken once, when it merges or closes
     ([waiting for a pull request](./github.md#waiting-for-a-pull-request)).

Each linked or awaited pull request becomes a row with **Unlink** or **Stop waiting**. A wait for a
pull request that has already merged or closed wakes the session at once and never shows as a row.

## 5. Hand a turn back to the model

Each finished turn that has text has a **Discuss in chat** button. It puts one message in the
conversation, with the two ids filled in:

> Read the result of turn `<turn id>` in Kiro session `<session id>`.

The model then reads the turn with `kiro_get_transcript`. The button says "Passed to Claude" for a
few seconds, then **Ask again**.

You don't need the button for the model to know what you did. After each follow-up, link, unlink,
wait or stop, the card leaves the model a note with the session, turn and pull request ids, and none
of the text you typed. The description of `kiro_show_sessions` tells the model to read that note,
or the session itself, before it acts on a session the card showed.

## 6. Delete a session

1. Open **Delete this session**, the last line of the card.
2. Read what would be lost. The card checks first, then lists only what is there: a running turn
   ("Kiro stops at once."), the transcript, waiting prompts and waits for pull requests. What Kiro
   has pushed to GitHub stays there.
3. Choose **Delete now**, or **Keep it** to close the box.

The session shows **Being deleted**, then **This session was deleted.** once Kiro confirms it. If
something changes while the box is open, such as a turn starting, the card closes the box and says
why, so you never confirm against stale facts.

## If something goes wrong

| What you see                                                                  | What to do                                                                                                                                          |
| ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude's desktop app calls `kiro_show_sessions` but shows only the raw result | It still holds the tool list from before the card existed. Quit it completely (⌘Q on macOS), open it again and start a new chat.                    |
| A click says it is not confirmed                                              | **Try again** reuses the same idempotency key, so the action runs at most once. **Discard** drops it, and the next read shows what really happened. |
| The card has stopped updating                                                 | Press **Refresh**.                                                                                                                                  |
| No **Link or wait for a pull request** line                                   | GitHub wake is off in the deployment, or the session failed, is deleted or is being deleted.                                                        |
| An action is refused for a missing scope                                      | The token lacks `sessions:write` (follow-ups, pull requests) or `sessions:delete` (delete). See [scopes](./users.md#scopes).                        |

## Sources

- [Design: Session views in the conversation](./design/session-views.md), and the decisions it
  records: `0jaze08b` (a tool of its own opens the view), `jw5szs68` (the view acts through the
  tools that exist), `87hbtf98` (the view's tools are listed only for clients that declare MCP
  Apps) and `2mzcny6z` (the page is built with ext-apps), in [`docs/adr/decisions`](./adr/decisions/)
- [The session view in Using the MCP server](./mcp.md#the-session-view-two-more-tools-for-clients-with-mcp-apps):
  the two tools, who is offered them, and the exact behaviour of each button
- [`packages/mcp/src/tools.ts`](../packages/mcp/src/tools.ts) (`APP_TOOL_DEFS`),
  [`packages/mcp/src/view/`](../packages/mcp/src/view/) (the card; read pacing in
  [`schedule.ts`](../packages/mcp/src/view/schedule.ts), labels in
  [`template.html`](../packages/mcp/src/view/template.html))
- Screenshots: `packages/mcp/test/browser/session-page.test.ts` with `KIRO_REMOTE_SCREENSHOTS`
  ([how](./testing.md#the-sessions-page-in-a-browser)), against its fixture server
