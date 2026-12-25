# Act on sessions from the view through the tools that exist

## Context
A read-only view leaves the detour through the model for everything the person wants to say or do. Three tools that the view would call answer with a task when the request declares Tasks, and a task can take minutes or days. In the probe (#54) the view's calls did not declare Tasks and were answered at once. docs/design/session-views.md is the design (section 5.5).

## Decision
The view sends follow-ups, deletes sessions, and links, unlinks and waits for pull requests, by calling the tools that exist. Each click has an idempotency key of its own, and a follow-up goes out word for word with `whenBusy: "queue"`. An action counts as accepted when its call answers or when a read shows its effect, whichever is first. A delete takes two clicks. After an action the view leaves the model a note with ids and fixed words only, and a message to the conversation is sent only on a click. Launching, cancelling, and changing the model or mode are left out.

Options considered:
1. A read-only view. A bug in it can't change a session, but it was judged too little to be useful.
2. Action tools of the view's own, which answer at once in every host. Three more tools to build and keep alike, for a host that has not been seen.
3. The tools that exist (chosen).

## Scope
What the page can change, which tools it calls for that, and what it tells the model. It does not change those tools or their schemas.

## Consequences
- The view's actions wait for issue `s2e11hq8`, because overlapping calls with one key both run today. The delete button waits for `jntc4zjb`.
- The second click may be the only thing between a slip and a lost session: Claude did not ask before the probe's delete.
- The page must never turn session text into markup, because a script in it could act as the person.
- The model learns what was done only when it looks at the note or reads the session.
