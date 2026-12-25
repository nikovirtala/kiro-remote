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

/** How a turn stands, for the person: a tone for the colour and the words, which carry the meaning alone. */
export interface Ending {
  tone: "running" | "ok" | "bad" | "neutral";
  /** Whether the turn is over. A running turn has words but is not an ending. */
  over: boolean;
  words: string;
}

/**
 * How a turn is shown. A turn whose record says it runs while its session is idle,
 * failed or deleted has ended, and nobody recorded how: it is shown as ended with an
 * unknown result (SV-28).
 */
export function turnEnding(turn: Turn, sessionStatus: string): Ending {
  const reason = turn.reason?.trim();
  switch (turn.status) {
    case "queued":
      return { tone: "neutral", over: false, words: "Waiting to start" };
    case "running":
      if (sessionStatus === "idle" || sessionStatus === "deleted" || sessionStatus === "failed") {
        return { tone: "neutral", over: true, words: "Ended. The result is not known." };
      }
      return { tone: "running", over: false, words: "Running" };
    case "completed":
      return { tone: "ok", over: true, words: "Finished" };
    case "failed":
      return {
        tone: "bad",
        over: true,
        words: reason ? `Failed: ${reason}` : "Failed. No reason was recorded.",
      };
    case "refused":
      return {
        tone: "bad",
        over: true,
        words: reason ? `Refused: ${reason}` : "Refused. No reason was recorded.",
      };
    case "cancelled":
      return { tone: "neutral", over: true, words: "Cancelled" };
  }
}
