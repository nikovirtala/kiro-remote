# Name the session view's surfaces in the tool's and the page's metadata

## Context
The session view (ADR-0004) opens inline in the conversation. Antigravity lists the tools of an MCP server and can also show a tool's page in its side pane (`aux_pane`) or as a full-height sidebar view (`global`), when the tool's `_meta["com.google.antigravity/ui"].entrypoints` names them. The MCP Apps specification (`@modelcontextprotocol/ext-apps` 2.2.0) lets the page's resource say in `_meta.ui.prefersBorder` whether the host draws a border and background; `McpUiHostContext` has no such field, so the page cannot read a host's answer. `kiro_show_sessions` already takes `{}`, so an entrypoint needs no argument. ADR-0006 fixes what `tools/list` returns to a client without MCP Apps, and the 19 tools of every client must stay byte for byte.

## Decision
`kiro_show_sessions` carries `_meta["com.google.antigravity/ui"] = { entrypoints: [{ type: "aux_pane", title: "Kiro sessions", hideFloatingComposer: true }, { type: "global", title: "Kiro sessions" }] }` next to its `ui` and `ui/resourceUri` keys. `ui://kiro-remote/sessions.html` is read with `_meta: { ui: { prefersBorder: false } }` on its content item, so that a host does not draw its own frame round the card. `appToolMeta` takes the entrypoints as an optional parameter and knows nothing of Antigravity. A host that does not know the key ignores it. `kiro_view_activity` (`{ ui: { visibility: ["app"] } }`) and the 19 tools are unchanged, and only a client that declared MCP Apps is listed these two tools (ADR-0006).

Options considered:
1. Add the entrypoints to the tool only (chosen together with the resource hint).
2. Add a second tool for the side pane. It lists one more tool for every MCP Apps client and repeats the page.
3. Leave `prefersBorder` out and let each host decide. The default of a host is not known and differs between hosts (the specification says so), so the card's own paper may get a frame of another colour.

## Scope
`tools/list` metadata of `kiro_show_sessions` and the `resources/read` answer for the sessions page, in `packages/mcp/src/mcp-apps.ts`, `tools.ts` and `server.ts`.

## Consequences
- `test/fixtures/tools-list-apps.json` and `test/mcp-apps.test.ts` pin the new keys; the list of a client without MCP Apps is unchanged.
- A later Antigravity release may change the key or the entrypoint types, and then this decision is superseded.
- Whether a host honours `prefersBorder: false` and how Antigravity lays out the two entrypoints is seen only in those hosts, not in the tests.
