# 2.3 Tell the model what was done in the view

## Goal
After an accepted action the view leaves the host a note with ids and fixed words, and the description of `kiro_show_sessions` tells the model to look before it acts on a session.

## Notes
SV-38, SV-39, SV-40, SV-54. Design section 5.5, "Telling the model".

## Done when
- basic-host receives the note of the design after an action, with the last ten actions and no text from a session or a person
- After a host has refused one note, the view sends no more, and the action stands
- The description of the tool says to read the saved state or the session first
