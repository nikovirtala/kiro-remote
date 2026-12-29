# Send again on a follow-up moves the entry below it up under the pointer, and a second press sends that one

## Goal
After Send again on a follow-up, nothing in the log moves under the finger or the pointer that pressed it (SV-61).

## Notes
Found in PR #110 by every-button.test.ts with EVERY_BUTTON_PAUSES=all: in the state 'two follow-ups that the server refused', Send again on the first dismisses its entry (as the design says) and sends a new click whose entry comes last. The second refused follow-up's entry moves up, its Send again comes to stand under the pointer, and a second click 2 seconds later, at 900 pixels with a mouse, sends the second text too (kiro_send_prompt twice, two keys). Reproduce: EVERY_BUTTON_PAUSES=all EVERY_BUTTON_ONLY='two follow-ups' pnpm --filter @nikovirtala/kiro-remote-mcp exec vitest run --project browser test/browser/every-button.test.ts. The state presses only Dismiss with pauses in CI until this is repaired.

## Done when
#log [data-act=send-again] is in the pauses of the state 'two follow-ups that the server refused' in every-button.test.ts, and the file passes
