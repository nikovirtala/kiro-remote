/**
 * The `instructions` returned in `initialize` and `server/discover`. Clients
 * that do not support the Skills extension (Claude Desktop, Kiro) rely on this
 * text alone, so it carries the loop, the follow-up rule, the Tasks note and the retry rule. Keep it
 * short: clients put it in every prompt.
 */

/** The URI of the skill, for clients that support skills. */
export const SKILL_URI = "skill://kiro-remote-sessions/SKILL.md";

export const INSTRUCTIONS = `Hand coding work to a Kiro cloud session. Loop: kiro_launch_session, then kiro_wait_for_events (pass nextCursor as after; done when turnStatus is idle after a turn.completed or turn.failed event), then kiro_get_transcript. Send follow-ups with kiro_send_prompt and whenBusy: "queue" (the default steer fails on a busy session). With Tasks, kiro_launch_session and kiro_send_prompt return the turn's answer: skip the loop. Pass one idempotencyKey per logical call and reuse it on every retry. Delete finished sessions, but not one with an open PR when kiro_capabilities shows autoCloseOnMerge after_turn: the merge deletes it. Skills guide: ${SKILL_URI}`;
