/**
 * Draws the delete of a session: the last part of a session's page, below the pull requests. A
 * quiet line, "Delete this session", opens it, built like the line that opens the pull request
 * form. Open, it says what is lost, and only what is there, and has two buttons: Delete now, in
 * the colour for danger, and Keep it.
 *
 * Opening it changes nothing on the server, and reads: until reads sent after it opened have
 * answered it says so, with Keep it alone. Whether it is open is a fact of the rules
 * (`deleteArmed`, held with the words that were shown): the page's own `<details>` follows it and
 * never decides it, because a click on the line is taken here and not left to the browser. Closing
 * it, leaving the session, or a change of what would be lost closes it, and nothing the person taps
 * after that deletes. The part is the last thing on the page, so that what opens in it moves
 * nothing above it, and what the card says about the click (the server's refusal, a call that was
 * not confirmed) stands under the line.
 */

import {
  type ActionsState,
  type Click,
  DELETE_CHANGED,
  DELETE_LINE,
  DELETE_READING,
  DELETE_UNREAD,
  deleteBox,
  deleteClickWords,
  deleteSaid,
  isGone,
  type Offer,
  offered,
} from "./actions/index.ts";
import { el, setClass, setText, sync } from "./dom.ts";
import type { ViewState } from "./state.ts";

/** The elements of the delete part of the template. */
export interface DeleteRefs {
  root: HTMLElement;
  panel: HTMLDetailsElement;
  summary: HTMLElement;
  stops: HTMLElement;
  lost: HTMLElement;
  stays: HTMLElement;
  now: HTMLButtonElement;
  keep: HTMLButtonElement;
  /** Said under the line when the card closed it because what would be lost changed. */
  changed: HTMLElement;
  /** What became of the click: under the line, last in the part. */
  place: HTMLElement;
  placeWords: HTMLElement;
  placeNote: HTMLElement;
  placeDetail: HTMLElement;
  placeButtons: HTMLElement;
  /** What was said for each click and for the change, so that each is said once. Null before the first draw of a session. */
  said: Map<string, string> | null;
}

function need<T extends HTMLElement>(doc: Document, id: string): T {
  const node = doc.getElementById(id);
  if (!node) {
    throw new Error(`The page's template has no #${id}`);
  }
  return node as T;
}

/** Find the template's elements of this part. */
export function mountDelete(doc: Document): DeleteRefs {
  const refs: DeleteRefs = {
    root: need(doc, "del"),
    panel: need(doc, "del-panel"),
    summary: need(doc, "del-summary"),
    stops: need(doc, "del-stops"),
    lost: need(doc, "del-lost"),
    stays: need(doc, "del-stays"),
    now: need(doc, "del-now"),
    keep: need(doc, "del-keep"),
    changed: need(doc, "del-changed"),
    place: need(doc, "del-place"),
    placeWords: need(doc, "del-place-words"),
    placeNote: need(doc, "del-place-note"),
    placeDetail: need(doc, "del-place-detail"),
    placeButtons: need(doc, "del-place-buttons"),
    said: null,
  };
  setText(refs.summary, DELETE_LINE);
  // The part can take the focus when nothing in it can: see `keepFocus`.
  refs.root.tabIndex = -1;
  // Enter held down on the line changes nothing: only a new press toggles it.
  refs.summary.addEventListener("keydown", (e) => {
    if (e.repeat && (e.key === "Enter" || e.key === " ")) {
      e.preventDefault();
    }
  });
  // The browser would toggle the `<details>` itself, a moment before the rules know. The state
  // decides, so the click is taken here (main.ts), and the draw opens or closes it.
  refs.summary.addEventListener("click", (e) => e.preventDefault());
  return refs;
}

/** Forget what a session showed, before another one is drawn. */
export function clearDelete(refs: DeleteRefs): void {
  refs.placeButtons.replaceChildren();
  refs.said = null;
  refs.panel.open = false;
}

const OFFER_WORDS: Readonly<Partial<Record<Offer, string>>> = {
  retry: "Try again",
  discard: "Discard",
  dismiss: "Dismiss",
};

const TONE = {
  neutral: "tone-neutral",
  ok: "tone-ok",
  warn: "tone-running",
  bad: "tone-bad",
} as const;

/** The click on a delete that the card shows: the newest, unless it is accepted (the status says so then). */
function shown(a: ActionsState): Click | null {
  const c = a.clicks.findLast((x) => x.action === "delete");
  return c && deleteClickWords(c) !== null ? c : null;
}

/** Draw the delete part for the state. */
export function renderDelete(
  doc: Document,
  refs: DeleteRefs,
  announce: HTMLElement,
  s: ViewState,
): void {
  const focused = doc.activeElement as HTMLElement | null;
  const active = focused && refs.root.contains(focused) ? focused : null;
  const a = s.actions;
  const line = offered(a).delete;
  const armed = a.deleteArmed;
  refs.panel.hidden = !line;

  if (armed && a.deleteLost) {
    const box = deleteBox(a.deleteLost);
    setText(refs.stops, box.stops ?? "");
    refs.stops.hidden = box.stops === null;
    setText(refs.lost, box.lost);
    setText(refs.stays, box.stays);
    refs.stays.hidden = false;
    refs.now.hidden = false;
  } else if (armed) {
    // Until reads sent after it opened have answered, it says so, with Keep it alone.
    refs.stops.hidden = true;
    setText(refs.lost, a.deleteFailed ? DELETE_UNREAD : DELETE_READING);
    refs.stays.hidden = true;
    refs.now.hidden = true;
  }
  if (refs.panel.open !== (line && armed)) {
    refs.panel.open = line && armed;
  }
  const changed = line && !armed && a.deleteChanged;
  setText(refs.changed, changed ? DELETE_CHANGED : "");
  refs.changed.hidden = !changed;

  // Once the session is gone (deleted, being deleted or not found), no click of the delete is shown:
  // "Deleted" above and "Not deleted" below it would say two things.
  const gone = isGone(a) || s.notFound || s.session?.status === "deleted";
  const click = gone ? null : shown(a);
  const words = click ? deleteClickWords(click) : null;
  refs.place.hidden = words === null;
  setText(refs.placeWords, words?.words ?? "");
  setClass(refs.placeWords, `pc-words ${words ? TONE[words.tone] : "tone-neutral"}`);
  setText(refs.placeNote, words?.note ?? "");
  refs.placeNote.hidden = !words?.note;
  setText(refs.placeDetail, words?.detail ? `The server said: ${words.detail}` : "");
  refs.placeDetail.hidden = !words?.detail;
  sync(
    refs.placeButtons,
    (words?.offers ?? []).map((offer) => ({ offer, clickId: click?.id ?? "" })),
    (b) => b.offer,
    (b) => {
      const button = el(doc, "button", "btn", OFFER_WORDS[b.offer] ?? b.offer);
      button.type = "button";
      button.dataset.act = b.offer;
      return button;
    },
    (button, b) => {
      button.dataset.click = b.clickId;
    },
  );

  refs.root.hidden = refs.panel.hidden && refs.changed.hidden && refs.place.hidden;
  keepFocus(refs, active, doc);
  say(refs, announce, a, changed);
}

/**
 * When the focused button of this part goes (Delete now, Keep it, a button of the place), the
 * focus goes where Enter changes nothing: to the line, or to the part itself.
 */
function keepFocus(refs: DeleteRefs, active: HTMLElement | null, doc: Document): void {
  if (!active || !doc.hasFocus()) {
    return;
  }
  const visible =
    active.isConnected &&
    active.getClientRects().length > 0 &&
    getComputedStyle(active).visibility !== "hidden";
  if (visible) {
    return;
  }
  const target =
    refs.summary.getClientRects().length > 0
      ? refs.summary
      : refs.root.getClientRects().length > 0
        ? refs.root
        : (doc.getElementById("title") ?? doc.body);
  target.focus({ preventScroll: true });
}

/** Say each state of the click, and a change of what would be lost, once to a screen reader. */
function say(refs: DeleteRefs, announce: HTMLElement, a: ActionsState, changed: boolean): void {
  const seen = refs.said;
  const next = new Map<string, string>();
  let said: string | undefined;
  for (const c of a.clicks) {
    if (c.action !== "delete") {
      continue;
    }
    const words = deleteSaid(c);
    if (words === "") {
      continue;
    }
    next.set(c.id, words);
    if (seen !== null && seen.get(c.id) !== words) {
      said = words;
    }
  }
  if (changed) {
    next.set("changed", DELETE_CHANGED);
    if (seen !== null && !seen.has("changed")) {
      said = DELETE_CHANGED;
    }
  }
  refs.said = next;
  if (said !== undefined) {
    // The same words again are cleared first, or a screen reader would take them for no change.
    if (announce.textContent === said) {
      announce.textContent = "";
    }
    announce.textContent = said;
  }
}
