/**
 * What the view says to the model and to the conversation.
 *
 * Both are built from fixed words, ids and pull request references, and an id or reference is
 * checked before it goes in: anything that does not look like one is left out. Nothing a session
 * or a person wrote is ever put in. The host adds the message as the person's, and the model
 * reads the note as its own context, so a word that a stranger could have chosen is an
 * instruction the stranger could give.
 */

import { safeRef } from "./pr.ts";
import type { Click, ClickWords, NoteEntry, SendTiming } from "./types.ts";

/** How many actions the note lists. */
export const NOTE_ACTIONS = 10;

const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Whether `value` looks like an id that the server mints: a ULID, or a UUID (the turns that a
 * GitHub wake starts). A shorter or looser rule would let words through.
 */
export function isId(value: unknown): value is string {
  return typeof value === "string" && (ULID.test(value) || UUID.test(value));
}

/** An id, or null when it does not look like one. */
export function safeId(value: unknown): string | null {
  return isId(value) ? value : null;
}

/** The characters an idempotency key may have, and how many (docs/mcp.md). */
const KEY = /^[A-Za-z0-9._~:-]{1,128}$/;

export function isValidKey(value: unknown): value is string {
  return typeof value === "string" && KEY.test(value);
}

/**
 * A key for one click, from 16 random bytes that the page takes from its own source. A key is
 * made for a click and used for nothing else (SV-36).
 */
export function newIdempotencyKey(bytes: ArrayLike<number>): string {
  if (bytes.length < 16) {
    throw new RangeError("a key needs 16 bytes");
  }
  let hex = "";
  for (let i = 0; i < 16; i += 1) {
    hex += ((bytes[i] as number) & 0xff).toString(16).padStart(2, "0");
  }
  return `view.${hex}`;
}

/**
 * The message of **Discuss in chat** (SV-23): the sentence of the design with two ids. Null when
 * either is not an id, since a sentence without them says nothing the model can use.
 */
export function discussMessage(sessionId: unknown, turnId: unknown): string | null {
  if (!isId(sessionId) || !isId(turnId)) {
    return null;
  }
  return `Read the result of turn \`${turnId}\` in Kiro session \`${sessionId}\`.`;
}

const NOTE_START = "In the Kiro sessions view, the person: ";

function inSession(sessionId: string | null): string {
  return sessionId ? `session \`${sessionId}\`` : "a session";
}

/** One action, in fixed words. */
function describe(entry: NoteEntry): string {
  const { action } = entry;
  const sessionId = safeId(entry.sessionId);
  const ref = safeRef(entry.ref);
  const pr = ref ? `pull request \`${ref}\`` : "a pull request";
  const turn = safeId(entry.turnId);
  switch (action) {
    case "send":
      return `sent a follow-up to ${inSession(sessionId)}${turn ? ` (turn \`${turn}\`)` : ""}`;
    case "delete":
      return `asked to delete ${inSession(sessionId)}`;
    case "link":
      return `linked ${pr} to ${inSession(sessionId)}`;
    case "unlink":
      return `unlinked ${pr} from ${inSession(sessionId)}`;
    case "wait":
      return `asked to wait for ${pr} in ${inSession(sessionId)}`;
    case "stop":
      return `stopped waiting for ${pr} in ${inSession(sessionId)}`;
  }
}

/**
 * The note for `ui/update-model-context` (SV-39, SV-40): the last ten accepted actions, oldest
 * first, or all of them when there are fewer. Null when there is none. It replaces the note
 * before it, so it lists every action since the view was opened, ten at most. The entries are in
 * the order the actions were accepted. A page that holds one state per session joins their logs
 * in that order.
 */
export function noteText(log: readonly NoteEntry[]): string | null {
  const last = log.slice(-NOTE_ACTIONS);
  if (last.length === 0) {
    return null;
  }
  return `${NOTE_START}${last.map(describe).join("; ")}.`;
}

/* -------------------------------------------------------------------------- */
/* The follow-up on the card                                                  */
/* -------------------------------------------------------------------------- */

/** The statuses in which a turn runs, or is about to: a prompt then waits for it. */
const TURN_RUNS = new Set(["provisioning", "running", "awaiting_permission"]);

/**
 * When a follow-up sent now would run: at once on an idle session, after the running turn, or
 * after the prompts that are queued when no turn runs (one is starting). `queued` counts the
 * prompts that wait or are starting.
 */
export function sendTiming(status: string, queued: number): SendTiming {
  if (TURN_RUNS.has(status)) {
    return "after-turn";
  }
  return queued > 0 ? "after-queue" : "now";
}

/** What the button says it will do. */
export function sendLabel(timing: SendTiming): string {
  switch (timing) {
    case "now":
      return "Send now";
    case "after-turn":
      return "Send after the running turn";
    case "after-queue":
      return "Send after the queued prompts";
  }
}

/** What the card says after a person discards a follow-up that was not confirmed. */
export const DISCARDED_WORDS =
  "Discarded. It may have been sent, so look in the log before you send it again.";

const REFUSED: Readonly<Record<string, string>> = {
  "steer-unsupported": "The session does not take a prompt while a turn runs in this way.",
  busy: "The session is busy.",
  "queued-prompts": "The session has prompts waiting.",
  "session-not-found": "The session was not found.",
  "session-deleting": "The session is being deleted.",
  forbidden: "This login may not do that.",
  unauthorized: "You are signed out.",
  "insufficient-scope": "This login may not send prompts.",
  "repo-not-allowed": "The session's repositories are not permitted.",
  "key-reused": "The request key was already used for another request.",
};

/** Why a call was refused, in words. A code that is not known says only that it was refused. */
export function refusalWords(code: string | null): string {
  return (
    (code !== null && Object.hasOwn(REFUSED, code) ? REFUSED[code] : undefined) ??
    "The server refused it."
  );
}

const UNCONFIRMED: Readonly<Record<string, string>> = {
  timeout: "No answer came within 5 minutes.",
  "connection-lost": "The connection was lost before an answer came.",
  "idempotency-key-in-progress": "Kiro is still taking it.",
  unrecognised: "No usable answer came.",
  "unknown-error": "The server answered with an error that the card does not know.",
};

/**
 * Whether a code is one that says "not confirmed", and not a refusal. "Not linked" and "not
 * waiting" are among them: a retry of an unlink or a stop that worked can answer so.
 */
export function isUnconfirmedCode(code: string): boolean {
  return Object.hasOwn(UNCONFIRMED, code) || code === "not-linked" || code === "not-waiting";
}

/** Why a call is not confirmed, in words. */
export function unconfirmedWords(code: string | null): string {
  return (
    (code !== null && Object.hasOwn(UNCONFIRMED, code) ? UNCONFIRMED[code] : undefined) ??
    "No answer came."
  );
}

/**
 * How a follow-up stands, in words, and what the card offers for its text; null once there is
 * nothing to say, because its turn has started and the text is dropped. `why` is the reason of a
 * prompt that failed in the queue, already in words. A session that takes no follow-up (`canSend`
 * false: it failed or is gone) is offered nothing that would send one again. While another
 * follow-up is still out (`otherOut`), Send again is shown and held, and the note says why.
 */
export function followUpWords(
  c: Click,
  why?: string,
  canSend = true,
  otherOut = false,
): ClickWords | null {
  const w = c.action === "send" ? followUpStanding(c, why, canSend) : null;
  if (w === null) {
    return null;
  }
  const offers = canSend ? w.offers : w.offers.filter((o) => o !== "send-again" && o !== "retry");
  const held = otherOut && offers.includes("send-again") ? (["send-again"] as const) : [];
  return {
    ...w,
    offers,
    held,
    note:
      held.length > 0
        ? "Send again waits until the other follow-up has been sent, or you have chosen Try again or Discard on it."
        : w.note,
  };
}

function followUpStanding(c: Click, why: string | undefined, canSend: boolean): ClickWords | null {
  const words = (
    text: string,
    tone: ClickWords["tone"],
    offers: ClickWords["offers"],
    extra: { note?: string; detail?: string | null } = {},
  ): ClickWords => ({
    words: text,
    tone,
    offers,
    held: [],
    note: extra.note ?? null,
    detail: extra.detail ?? null,
  });
  switch (c.stage) {
    case "sending":
      return words("Sending\u2026", "neutral", []);
    case "refused":
      return words(
        `Not sent. ${refusalWords(c.reason)}`,
        "bad",
        ["send-again", "copy", "dismiss"],
        {
          detail: c.detail,
        },
      );
    case "unconfirmed": {
      // A retry that was refused does not say what became of the first attempt.
      const refusedRetry =
        c.attempts > 1 && c.reason !== null && !Object.hasOwn(UNCONFIRMED, c.reason);
      const tail = refusedRetry
        ? `Trying again was refused: ${refusalWords(c.reason)}`
        : unconfirmedWords(c.reason);
      const drops = "Discard drops the text from here, and it may still have been sent.";
      return words(
        `Not confirmed. It may have been sent. ${tail}`,
        "warn",
        ["retry", "discard", "copy"],
        {
          note: canSend ? `Try again sends the same request once more. ${drops}` : drops,
          detail: refusedRetry ? c.detail : null,
        },
      );
    }
    case "accepted":
      if (c.followUp === "failed") {
        return words(why ? `Did not run: ${why}` : "Did not run. No reason was recorded.", "bad", [
          "send-again",
          "copy",
          "dismiss",
        ]);
      }
      return c.followUp === "started"
        ? null
        : words("Sent. The text is kept here until its turn starts.", "ok", ["copy"]);
  }
}
