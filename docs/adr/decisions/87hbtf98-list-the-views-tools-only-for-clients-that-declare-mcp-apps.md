# List the view's tools only for clients that declare MCP Apps

## Context
`tools/list` is the same for every client today. The tools of the session view open nothing in a client without MCP Apps, and every tool on the list costs each agent context. On 2026-07-28 each request carries the client's capabilities. On the 2025 era they come only in `initialize`, which `/mcp` forgets, because it serves each request with a fresh server. docs/design/session-views.md is the design (section 5.2).

## Decision
`tools/list` has the 19 tools, and also `kiro_show_sessions` and `kiro_view_activity` when the server can see that the client declared `io.modelcontextprotocol/ui` with the type `text/html;profile=mcp-app`. The list of every other client stays as it is, byte for byte. The page is left out of `resources/list`.

Options considered:
1. List the tools for every client. It also reaches hosts on the 2025 era, but every agent pays for a tool that opens nothing.
2. Remember a 2025 client in a signed session id. It reaches those hosts too, but `/mcp` has no sessions, and whether the SDK's stateless handling allows one was not tested.
3. Decide by what the server can see (chosen).

## Scope
`tools/list` and `resources/list` in `packages/mcp`, over `/mcp` and stdio.

## Consequences
- The two protocol eras no longer return the same tools over `/mcp`, and `docs/mcp.md` has to say so.
- A host that has MCP Apps and speaks the 2025 era to `/mcp` gets no view. Options 1 and 2 are the ways out if one matters.
- The page needs a handler of its own in front of the SDK's, which lists every resource registered with it.
- Leaving the tools out is tidiness and not protection: they give nothing that the other tools don't, under the same scope.
