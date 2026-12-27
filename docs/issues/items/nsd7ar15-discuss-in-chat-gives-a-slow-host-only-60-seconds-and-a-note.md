# Discuss in chat gives a slow host only 60 seconds, and a note is not sent again when its turn id becomes known

## Goal
A host that asks the person before it takes a message is not reported as a refusal because it is slow, and a note that was sent without a turn id says it once a read gives or corrects it.

## Notes
Found in review of #96 (2.1 and 2.3). (1) app.sendMessage uses the SDK's 60-second limit, so a slower host shows 'Claude didn't take it' although the message may arrive; other calls of the card give a call 5 minutes (CALL_TIMEOUT_MS). (2) NoteSender sends from onAccepted only; a follow-up accepted by a read has no turn id then, and a guess that a later answer corrects is not sent again. Both were left as they were in #96.

## Done when
sendMessage is given a limit that suits a host that asks first, and a slower answer is not said as a refusal; a note is sent again when an entry's turn id becomes known or changes, and not otherwise; tests for both.
