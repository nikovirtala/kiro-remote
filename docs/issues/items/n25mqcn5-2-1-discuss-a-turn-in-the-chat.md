# 2.1 Discuss a turn in the chat

## Goal
**Discuss in chat** on an ended turn with text asks the model to read that turn, in fixed words with two ids.

## Notes
SV-22, SV-23, SV-59, SV-60. Design section 5.5.

## Done when
- basic-host receives exactly the sentence of the design for one click, and nothing without a click
- A second press sends nothing, **Ask again** sends one more, and the button never says that the message was sent or approved
- A turn whose text holds instructions sends the same sentence
