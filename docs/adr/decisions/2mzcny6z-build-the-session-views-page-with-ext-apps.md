# Build the session view's page with ext-apps

## Context
A page in MCP Apps talks to its host over postMessage, with a handshake, size changes, display modes and tool calls. `@modelcontextprotocol/ext-apps` is the extension's own client for that. The page runs in the host's sandbox, where the default policy blocks every connection. docs/design/session-views.md is the design (section 5.6).

## Decision
`@modelcontextprotocol/ext-apps` becomes a dependency, used only by the page. The page is one HTML file with its script and style inside. It loads nothing from the network, declares no outside address, and does not set `ui.domain`.

Options considered:
1. Write the protocol by hand. No dependency, but the handshake and its changes would be ours to follow.
2. Use the extension's package (chosen).

## Scope
The page's source and build in `packages/mcp`. The server and the other packages don't use the dependency.

## Consequences
- One more dependency to upgrade together with the MCP SDK. The server's own code does not use it.
- The page is built into one file as a step of the build.
- The page is about 225 KB (60 KB compressed) before it does anything. It is fetched rarely, and a host may cache it.
