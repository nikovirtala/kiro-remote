# 0.4 Decide how `kiro-remote login` learns its client id (Q-10)

## Goal
Choose between keeping the CIMD URL `<host>/oauth/clients/cli.json` for the CLI, with a CIMD policy for exactly that URL, and publishing a regular app client's id at a well-known URL.

## Notes
Design Q-10 and section 5.3. The passkey page needs a regular app client with the `/passkeys/added` callback either way. Recommendation: keep the CIMD URL, so the CLI needs no new configuration.

## Done when
- The choice is in a comment, and the design's section 5.3 and Q-10 say it.
