# 2.2 Send a follow-up from the card

## Goal
A text box on the session's page sends a follow-up, and the card shows what became of it.

## Notes
SV-29, SV-32, SV-33, SV-34, SV-36, SV-45, SV-46, SV-47, SV-48, SV-51, SV-55, SV-56, SV-57. SV-42 is met by issue `s2e11hq8` (#56). Design section 5.5. The state of an action (sent, accepted, refused, not confirmed) is built here once, for 2.4 and 3.3 to use. An answer `idempotency-key-in-progress` means "not confirmed".

## Done when
- Each worked example of section 7 about a follow-up is a test: from the card, the answer is lost, the same text twice, the view goes away, the session is deleted first
- The text arrives exactly as typed, with line breaks, quotes and emoji
- One click makes one call with a key of its own, and **Try again** uses the same key
- A session that failed, is deleted or is not found has no text box
- Screenshots of each state, wide and phone-sized
