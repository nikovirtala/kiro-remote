# Show sessions in a view that a tool of its own opens

## Context
What a running turn does, and a turn that GitHub started, reach the person only when a model reads the events and retells them. MCP Apps lets a tool result open an interactive page inside the conversation. A probe on 2026-12-25 (#54) showed that Claude's desktop app and iOS open such a page, ask before none of its tool calls and don't put their results in front of the model. The web and Android were not tried. docs/design/session-views.md is the design (sections 5.1, 5.3 and 5.4).

## Decision
A new read-only tool, `kiro_show_sessions { sessionId? }`, opens the view. No tool that exists opens it. The view is fed by `kiro_view_activity`, a tool with the visibility `["app"]` that answers at once with short rows, the turns from the turn records, the session's status and a cursor. The view polls: every 3 seconds while a turn runs, every 30 or 60 seconds otherwise, and not at all when it can tell that it is off screen or when nothing has changed for an hour. It takes only the session's id from the call that opened it and reads everything else again.

Options considered:
1. Attach the view to `kiro_get_session` and `kiro_launch_session`. No new tool, but a card for every check in a loop, and with Tasks an empty card until the turn is over.
2. A tool of its own (chosen).
3. Let the view read with `kiro_wait_for_events`. No second tool, but ten times the bytes, no turn records, and a Lambda held for each open view.
4. A web page on kiro-remote's own host. It works with any client, but needs a browser session of its own and takes the person out of the conversation.

## Scope
The tools `kiro_show_sessions` and `kiro_view_activity`, the page they serve, and what the page reads and when. It does not change the 19 tools that exist.

## Consequences
- Two more tools to keep, one of them for the model to choose from. Its description has to keep it from being used where a read was meant.
- A view on a running turn makes about 20 calls a minute.
- A host that asks the person before each read makes the view useless there. Claude doesn't, where it was tried.
- Hosts load a view anew within minutes, so it keeps nothing that matters in memory. A follow-up that was typed and not sent can be lost.
