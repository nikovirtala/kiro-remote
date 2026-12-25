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
import type { NoteEntry } from "./types.ts";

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
