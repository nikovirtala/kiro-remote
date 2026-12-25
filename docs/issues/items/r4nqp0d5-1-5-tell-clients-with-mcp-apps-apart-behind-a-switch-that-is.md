# 1.5 Tell clients with MCP Apps apart, behind a switch that is off

## Goal
The MCP server can see that a client declared MCP Apps, and can add tools and a page for it alone. A switch in the server factory keeps it off, so nobody's tools change.

## Notes
Split from 1.4, so that it can be built beside 1.1 and 1.2. SV-1 to SV-7 and SV-50 as far as `kiro_show_sessions`, the detection and the page's handler go. `kiro_view_activity` and the real page come in 1.4, which turns the switch on. Design sections 5.1 and 5.2.

## Done when
- With the switch off, the fixture of 19 tools and `resources/list` are byte for byte what they were, over `/mcp` and stdio, for clients with and without MCP Apps
- With the switch on, in tests: the four rows of the table in section 5.2, on both transports
- With the switch on, `resources/read` serves a page that is handed in, and `resources/list` doesn't name it
