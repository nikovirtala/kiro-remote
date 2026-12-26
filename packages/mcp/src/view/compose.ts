/**
 * What the text box at the bottom of a session's page shows, as a function of the card's state
 * and what is typed in it. The page draws these facts and holds the box's text itself: nothing
 * here reads or writes the DOM, so a read of the session cannot touch what the person is typing.
 *
 * What is offered comes from the rules of an action (`offered`, SV-48 and SV-51), what the
 * button says from `sendLabel`, and whether it does anything from `isBusy` (SV-47).
 */

import { DISCARDED_WORDS, isBusy, offered, sendLabel, sendTiming } from "./actions/index.ts";
import type { ViewState } from "./state.ts";

export interface ComposeFacts {
  /** The box takes text and Send is shown. */
  open: boolean;
  /**
   * The session can no longer take a follow-up (it failed, is deleted, is being deleted) and the
   * box holds text: it stays, locked, so that the person can copy it.
   */
  kept: boolean;
  /** What Send says it will do: now, or after the running turn. */
  label: string;
  /** Send does nothing now: the box is empty or holds only white space, or a click is still out. */
  disabled: boolean;
  /** The line under the box, or "". */
  note: string;
}

/** Prompts that wait or are starting, which a follow-up sent now stands behind. */
function waitingPrompts(s: ViewState): number {
  return s.queue.items.filter((q) => q.status === "queued" || q.status === "delivered").length;
}

/**
 * `typed` is the box's text as it is. `discarded` is whether the last thing the person did was
 * discard a follow-up that was not confirmed.
 */
export function composeFacts(s: ViewState, typed: string, discarded: boolean): ComposeFacts {
  const open = offered(s.actions).followUp;
  const kept = !open && typed !== "";
  const waiting = isBusy(s.actions, "send");
  const unconfirmed = s.actions.clicks.some(
    (c) => c.action === "send" && c.stage === "unconfirmed",
  );
  let note = "";
  if (kept) {
    note =
      "This session can no longer take a follow-up. The text is kept here so that you can copy it.";
  } else if (unconfirmed) {
    // The box waits for the person here, not for the server.
    note =
      "The follow-up above is not confirmed. Choose Try again or Discard above before you send another.";
  } else if (waiting) {
    note = "Waiting for the follow-up above to be sent.";
  } else if (discarded) {
    note = DISCARDED_WORDS;
  }
  return {
    open,
    kept,
    label: sendLabel(sendTiming(s.session?.status ?? "", waitingPrompts(s))),
    // Only an empty text, or one of white space alone, is not sent. Nothing else is looked at.
    disabled: waiting || typed.trim() === "",
    note,
  };
}
