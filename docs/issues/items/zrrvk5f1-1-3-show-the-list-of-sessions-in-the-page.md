# 1.3 Show the list of sessions in the page

## Goal
Opened without a session, the page lists the sessions, loads more, and opens one and goes back.

## Notes
Design section 5.4, "The list". It reads `kiro_list_sessions` as it is and leaves out deleted sessions.

## Done when
- Screenshots from basic-host of a full list, an empty one and one with more to load, wide and phone-sized
- A test where most of a page is deleted sessions: the list reads on until it has ten rows or no page is left
- A test that the list reads every 30 or 60 seconds, and stops off screen
