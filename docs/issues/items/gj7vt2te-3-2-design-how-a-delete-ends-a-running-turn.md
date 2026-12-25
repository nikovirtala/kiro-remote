# 3.2 Design how a delete ends a running turn

## Goal
A short design settles what issue `jntc4zjb` leaves open: the mark, how a followed turn notices, that nothing starts afterwards, automatic closes, and a delete that Kiro does not confirm.

## Notes
`docs/design/`, with the design-docs skill. It uses what #58 built: `LOCKED_SESSION_STATUSES`, the first ending of a turn, and `deletedTurnId`. The work that follows from it is planned from that design.

## Done when
- The design answers each point in the notes of `jntc4zjb`, and a fresh reader has reviewed it
- It is accepted, and its decisions are ADRs
