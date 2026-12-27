/**
 * What the card says about a delete: the line that opens it, what is lost, and how the one click
 * stands. Like the rest of this folder it uses no DOM and no clock. The words say only what is
 * there to lose: a turn that is not running is not mentioned, nor a wait that does not exist.
 */

import type { Click, ClickWords, Lost } from "./types.ts";
import { isUnconfirmedCode } from "./words.ts";

/** The quiet line that opens the delete. */
export const DELETE_LINE = "Delete this session";

/** What stays: said under what is lost, in smaller type. */
export const DELETE_STAYS = "What Kiro has pushed to GitHub stays there.";

/** The first sentence, only while a turn runs. */
const STOPS = "Kiro stops at once.";

/** The words of an open delete: the sentence about a running turn (or null), what is lost, what stays. */
export interface DeleteBox {
  readonly stops: string | null;
  readonly lost: string;
  readonly stays: string;
}

function count(n: number, one: string, many: string): string {
  return n === 1 ? `one ${one}` : `${n} ${many}`;
}

/** "a, b and c": what is lost, from the transcript on. */
function joined(items: readonly string[]): string {
  if (items.length <= 1) {
    return items.join("");
  }
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/** What a delete ends, and only what is there. The transcript always goes. */
export function deleteBox(lost: Lost): DeleteBox {
  const items = ["The transcript"];
  if (lost.prompts > 0) {
    items.push(count(lost.prompts, "waiting prompt", "waiting prompts"));
  }
  if (lost.waits > 0) {
    items.push(count(lost.waits, "wait for a pull request", "waits for a pull request"));
  }
  return {
    stops: lost.turn ? STOPS : null,
    lost: `${joined(items)} ${items.length === 1 ? "is" : "are"} lost.`,
    stays: DELETE_STAYS,
  };
}

/** What the open box says until reads sent after it opened have answered: Keep it alone. */
export const DELETE_READING = "Reading what would be lost\u2026";

/** What it says when such a read failed: still no Delete now, and the next read that works brings it. */
export const DELETE_UNREAD = "What would be lost could not be read. The card tries again.";

/** The card's words when the line was closed because what would be lost changed. */
export const DELETE_CHANGED =
  "What would be lost changed, so the delete was closed. Open it again to read it.";

/** Why a delete was refused, in a few words, or null when the card has none: the server's text is shown. */
function refusalWords(code: string | null): string | null {
  switch (code) {
    case "forbidden":
      return "this login may not delete it.";
    case "unauthorized":
      return "you are signed out.";
    case "insufficient-scope":
      return "this login may not delete sessions.";
    case "session-not-found":
      return "the session is not found. It may be deleted already.";
    case "repo-not-allowed":
      return "the session's repositories are not permitted.";
    default:
      return null;
  }
}

/**
 * How the one click on a delete stands, for the place under the line, or null when there is
 * nothing to say: while it is accepted the status says "Being deleted" and the card says that the
 * session is deleted when it is.
 */
export function deleteClickWords(c: Click): ClickWords | null {
  if (c.action !== "delete") {
    return null;
  }
  const words = (
    text: string,
    tone: ClickWords["tone"],
    offers: ClickWords["offers"],
    extra: { note?: string | null; detail?: string | null } = {},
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
      return words("Deleting\u2026", "neutral", []);
    case "refused": {
      const why = refusalWords(c.reason);
      return words(`Not deleted: ${why ?? "the server refused it."}`, "bad", ["dismiss"], {
        detail: why === null ? c.detail : null,
      });
    }
    case "unconfirmed": {
      const refusedRetry = c.attempts > 1 && c.reason !== null && !isUnconfirmedCode(c.reason);
      const why = refusedRetry ? refusalWords(c.reason) : null;
      return words(
        refusedRetry
          ? `No answer came, so the session may be being deleted. Trying again was refused: ${why ?? "the server refused it."}`
          : "No answer came, so the session may be being deleted. Try again is safe: it is done once at most.",
        "warn",
        ["retry", "discard"],
        {
          note: "Discard: it may still have gone through.",
          detail: refusedRetry && why === null ? c.detail : null,
        },
      );
    }
    case "accepted":
      return null;
  }
}

/** What a screen reader hears for the click: its words, or that the session is being deleted. */
export function deleteSaid(c: Click): string {
  const w = deleteClickWords(c);
  if (w) {
    return w.words;
  }
  return c.action === "delete" && c.stage === "accepted" ? "Being deleted." : "";
}
