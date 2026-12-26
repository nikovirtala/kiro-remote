# Record which client asked for what on /mcp

## Goal
An operator can see from the log which MCP method a client called, when, and how it was answered.

## Notes
On 2026-12-26 the session view opened on iOS and not in the desktop app. The question was whether the desktop app had asked for the page. Nothing here could say: the HTTP API has no access log, and the API function logs only its start and end. The answer had to be guessed from the size of the largest answer in each minute. (The cause was the app's own old list of tools.)

What helps: one line for each request, with the method, the name of the tool or the address of the resource, the protocol version, the client's name and version, whether it declared MCP Apps and Tasks, the status, the size and the time it took. No argument, no result, no token, and no user id. The view reads every 3 seconds, so weigh the cost, and log a successful poll at a lower level or count it.

## Done when
- The log answers "did this client read the page after the tool call?" for one minute of traffic, shown with a query
- A test holds that no argument, result, token or user id is in the line
- What it costs with one view open for an hour is in the description
