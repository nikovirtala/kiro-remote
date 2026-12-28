/** The words and addresses the page shows, as plain functions of the data. */

import type { PullRef, Turn } from "./wire.ts";

/** How long ago, as "just now", "12 seconds ago", "a minute ago", "5 minutes ago", "2 hours ago". */
export function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 5) {
    return "just now";
  }
  if (s < 60) {
    return `${s} seconds ago`;
  }
  const m = Math.round(s / 60);
  if (m <= 1) {
    return "a minute ago";
  }
  if (m < 60) {
    return `${m} minutes ago`;
  }
  const h = Math.round(m / 60);
  if (h <= 1) {
    return "an hour ago";
  }
  if (h < 48) {
    return `${h} hours ago`;
  }
  return `${Math.round(h / 24)} days ago`;
}

/**
 * How long, in words, rounded down so that it never says more than is known: "1 minute",
 * "12 minutes", "1 hour", "3 hours". Under a minute it is "less than a minute".
 */
export function spanWords(ms: number): string {
  const m = Math.floor(Math.max(0, ms) / 60_000);
  if (m < 1) {
    return "less than a minute";
  }
  if (m < 60) {
    return m === 1 ? "1 minute" : `${m} minutes`;
  }
  const h = Math.floor(m / 60);
  return h === 1 ? "1 hour" : `${h} hours`;
}

/** A length of time, as "7 s", "2 min 5 s" or "1 h 3 min". */
export function span(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) {
    return `${s} s`;
  }
  const m = Math.floor(s / 60);
  if (m < 60) {
    return s % 60 === 0 ? `${m} min` : `${m} min ${s % 60} s`;
  }
  const h = Math.floor(m / 60);
  return m % 60 === 0 ? `${h} h` : `${h} h ${m % 60} min`;
}

/** The time a turn took, when the record has both ends. */
export function turnSpan(turn: Pick<Turn, "startedAt" | "endedAt">): string | undefined {
  if (!turn.startedAt || !turn.endedAt) {
    return undefined;
  }
  const ms = Date.parse(turn.endedAt) - Date.parse(turn.startedAt);
  return Number.isFinite(ms) && ms >= 0 ? span(ms) : undefined;
}

/** How many characters `asked` holds: `PROMPT_HEAD_CHARS` of core (repo/text.ts), which the page does not import. */
export const ASKED_CHARS = 200;

/**
 * What a turn was asked, as the card shows it. The server holds the first 200 characters, cut by
 * code points, and the card cannot tell a prompt of exactly 200 from a longer one, so a text that
 * long is taken as cut: it ends at the last whole word, and says that there is more with an
 * ellipsis. A text with no space in it (a long address, Chinese) is kept to its 200 characters.
 * A shorter text is shown as it is.
 */
export function askedWords(asked: string): string {
  const chars = Array.from(asked);
  if (chars.length < ASKED_CHARS) {
    return asked;
  }
  const head = chars.slice(0, ASKED_CHARS).join("");
  const words = head.replace(/\s+\S*$/u, "");
  // A lone surrogate or a replacement character at the end is the half of a character.
  const whole = (words === "" ? head : words).replace(/[\uD800-\uDFFF\uFFFD]+$/u, "");
  return `${whole.trimEnd()}\u2026`;
}

const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;

/**
 * The address of a pull request, built from the link record's repository and number and
 * from nothing else (SV-24). Undefined when the record does not look like a pull request,
 * and the page then shows the reference as plain text.
 */
export function pullUrl(ref: Pick<PullRef, "repo" | "number">): string | undefined {
  if (!REPO.test(ref.repo) || !Number.isSafeInteger(ref.number) || ref.number < 1) {
    return undefined;
  }
  if (ref.repo.split("/").some((part) => part === "." || part === "..")) {
    return undefined;
  }
  return `https://github.com/${ref.repo}/pull/${ref.number}`;
}

/** "owner/repo#7". */
export function pullName(ref: Pick<PullRef, "repo" | "number">): string {
  return `${ref.repo}#${ref.number}`;
}

/** The session's status in plain words. A word the page does not know is shown as it is. */
export function statusWords(status: string, deleting: boolean): string {
  if (deleting && status !== "deleted") {
    return "Being deleted";
  }
  switch (status) {
    case "provisioning":
      return "Starting";
    case "running":
      return "Running";
    case "awaiting_permission":
      return "Waiting for permission";
    case "idle":
      return "Idle";
    case "failed":
      return "Failed";
    case "deleted":
      return "Deleted";
    default:
      return status || "Unknown";
  }
}

/**
 * What a reason the server wrote is, in words for a person. The codes are those that core and the
 * bridge write for a prompt that did not run (`prompt.failed`, the queue's `failReason`) and for a
 * turn's `stopReason`. A reason that is not one of them is free text, or a code the page does not
 * know yet, and is shown as it is. The words continue a line such as "Did not run: ...".
 */
const REASON_WORDS: Readonly<Record<string, string>> = {
  not_sent: "the prompt could not be sent to the session",
  session_failed: "the session failed",
  session_deleted: "the session was deleted",
  session_deleted_externally: "the session was deleted in Kiro, outside kiro-remote",
  session_busy: "the session was busy when the prompt was about to start",
  kiro_key_unavailable: "no Kiro key could be read for this login",
  refusal: "Kiro refused the request",
  cancelled: "the turn was cancelled",
};

/** The words for a reason, or undefined when there is none. */
export function reasonWords(reason: string | null | undefined): string | undefined {
  const text = reason?.trim();
  if (!text) {
    return undefined;
  }
  return Object.hasOwn(REASON_WORDS, text) ? REASON_WORDS[text] : text;
}

/** How a turn stands, for the person: a tone for the colour and the words, which carry the meaning alone. */
export interface Ending {
  tone: "running" | "ok" | "bad" | "neutral";
  /** Whether the turn is over. A running turn has words but is not an ending. */
  over: boolean;
  words: string;
}

/** What {@link entryEnding} reads of an entry. */
export interface EndingFacts {
  status: "queued" | "starting" | "running" | "completed" | "failed" | "refused" | "cancelled";
  /** `queue`: the turn has no record, so the prompt did not run if it failed. */
  source: "record" | "queue";
  reason: string | null;
}

/**
 * How a prompt or turn is shown. A turn whose record says it runs while its session is idle,
 * failed or deleted has ended, and nobody recorded how: it is shown as ended with an
 * unknown result (SV-28).
 */
export function entryEnding(entry: EndingFacts, sessionStatus: string): Ending {
  const why = reasonWords(entry.reason);
  switch (entry.status) {
    case "queued":
      return {
        tone: "neutral",
        over: false,
        words: entry.source === "queue" ? "Waiting in the queue" : "Waiting to start",
      };
    case "starting":
      return { tone: "neutral", over: false, words: "Starting" };
    case "running":
      if (sessionStatus === "idle" || sessionStatus === "deleted" || sessionStatus === "failed") {
        return { tone: "neutral", over: true, words: "Ended. The result is not known." };
      }
      return { tone: "running", over: false, words: "Running" };
    case "completed":
      return { tone: "ok", over: true, words: "Finished" };
    case "failed": {
      // A prompt that failed in the queue never ran.
      const head = entry.source === "queue" ? "Did not run" : "Failed";
      return {
        tone: "bad",
        over: true,
        words: why ? `${head}: ${why}` : `${head}. No reason was recorded.`,
      };
    }
    case "refused":
      return {
        tone: "bad",
        over: true,
        words: why ? `Refused: ${why}` : "Refused. No reason was recorded.",
      };
    case "cancelled":
      return { tone: "neutral", over: true, words: "Cancelled" };
  }
}
