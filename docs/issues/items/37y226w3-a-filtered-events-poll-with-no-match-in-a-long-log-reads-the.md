# A filtered events poll with no match in a long log reads the whole log again on every poll

## Goal
A poll with `types` over a log of several pages, with no matching event yet, reads up to 16 pages once per poll (every 20 seconds) from the cursor the client passed, because at its deadline without a bound the cursor stays at `after`. Make that cost less than the whole log per poll, or decide it is acceptable.

## Notes
Left out of n76qs6m8 and decision kyhhmrsv on purpose: moving the cursor at the deadline would contradict the skill and the REST page ("the cursor stays when nothing matches"), and a time-based bound instead of 16 pages is an open question in kyhhmrsv. Today the largest log has 9 pages, so a waiting agent on it reads about 9 MB every 20 seconds (a consistent read, 256 read capacity units per MB), and the first look of every poll is the slow one (0.24 to 0.82 s a page measured from outside the region). Options: answer at the deadline with the cursor moved to the last event looked at when the whole log was read, with a flag so a client can tell; remember the place between polls in the cursor (a second number); a time bound.

## Done when
A decision (or a note on kyhhmrsv) says which of the options holds; a test shows the cost in Queries of a second poll over the same long log with nothing new.
