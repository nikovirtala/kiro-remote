# 1.2 Build the page that follows one session

## Goal
The page `sessions.html`, built into one file in `packages/mcp`, connects to a host, shows one session and reads its activity on the schedule of the design. Nothing serves it yet.

## Notes
SV-18, SV-19, SV-20, SV-24, SV-25, SV-26, SV-27, SV-28, SV-58. Design sections 5.4 and 5.6. Adds `@modelcontextprotocol/ext-apps`, only for the page. The page of the experiment (#54) is a reference for the connection and is not copied.

## Done when
- The page runs in basic-host, the reference host of ext-apps, against fixture answers. Screenshots of a running, completed, failed, GitHub-started and deleted session, wide and phone-sized, light and dark
- Tests with a fake clock show each row of the schedule in section 5.4, also off screen, and the stop after an hour
- Text with HTML, a link and a script in it shows as text, and the page has no request to anything outside itself
- The size of the built page is in the pull request
