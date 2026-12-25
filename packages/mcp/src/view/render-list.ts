/**
 * Draws the state of the list of sessions.
 *
 * Text from sessions is set as text, as everywhere in this folder (render.ts). A row is
 * one button, and the rows are kept between draws (one element per session id), so the
 * person's focus stays on the row they are on while the list is read again.
 */

import { ago, statusWords } from "./format.ts";
import type { ListState } from "./list.ts";
import { el, type Refs, setClass, setText, statusTone, sync } from "./render.ts";
import { listStopFor, type StopReason } from "./schedule.ts";
import type { ListedSession } from "./wire.ts";

/** What a session is called when it has no title. */
export const NO_TITLE = "Untitled session";

export const titleOfListed = (s: ListedSession): string => s.title?.trim() || NO_TITLE;

/**
 * How long ago the session was last written to, as the row shows it.
 *
 * It is counted from `updatedAt` and not from `createdAt`. The list is ordered by `updatedAt`
 * (list.ts), so with it the ages grow from the top of the list to the bottom, and a session
 * that has just run a turn says so. With `createdAt` a session that is working now could
 * say "3 days ago" and sit above one that says "an hour ago", which looks like a mistake.
 * The words say "Updated" so that it is not read as the session's age.
 */
export function rowAge(s: ListedSession, now: number): string {
  const at = s.updatedAt ? Date.parse(s.updatedAt) : Number.NaN;
  return Number.isFinite(at) ? `Updated ${ago(now - at)}` : "";
}

/** The name a screen reader gives the row's button: what it opens, then what the row shows. */
function rowName(s: ListedSession, now: number): string {
  const parts = [
    `Open session ${titleOfListed(s)}`,
    statusWords(s.status, false),
    s.repos.join(", "),
    rowAge(s, now),
  ];
  return parts.filter((p) => p !== "").join(". ");
}

/** The words that say why the list is not being read, or that a read failed. Empty when all is well. */
export function listNotice(l: ListState, stop: StopReason | undefined): string {
  if (stop?.kind === "failed") {
    return `The sessions could not be read${l.error ? `: ${l.error.slice(0, 200)}` : ""}. Choose Refresh to try again.`;
  }
  if (l.failures > 0) {
    return "The last read failed. Trying again.";
  }
  if (stop?.kind === "quiet") {
    return "Stopped reading because nothing has changed for an hour. Touch the card or choose Refresh to read again.";
  }
  return "";
}

/** What the list says about itself when it has no rows to say it, or stopped before the end. */
export function listNoteFor(l: ListState): string {
  if (!l.loaded) {
    return "";
  }
  if (l.rows.length === 0) {
    return l.cutShort
      ? `No sessions among the newest ${l.scanned}. Choose Load more to look further.`
      : "You have no sessions.";
  }
  return l.cutShort
    ? `Stopped after looking through ${l.scanned} sessions. Choose Load more to go on.`
    : "";
}

function makeRow(doc: Document): HTMLElement {
  const li = el(doc, "li", "session");
  const button = el(doc, "button", "srow");
  button.type = "button";
  const title = el(doc, "span", "stitle");
  const meta = el(doc, "span", "smeta");
  meta.append(el(doc, "span", "sstatus"), el(doc, "span", "srepos"), el(doc, "span", "sage"));
  button.append(title, meta);
  li.append(button);
  return li;
}

function drawRow(li: HTMLElement, s: ListedSession, now: number): void {
  const button = li.children[0] as HTMLButtonElement;
  button.dataset.id = s.id;
  const name = rowName(s, now);
  if (button.getAttribute("aria-label") !== name) {
    button.setAttribute("aria-label", name);
  }
  setText(button.children[0] as HTMLElement, titleOfListed(s));
  const meta = button.children[1] as HTMLElement;
  const status = meta.children[0] as HTMLElement;
  setText(status, statusWords(s.status, false));
  setClass(status, `sstatus tone-${statusTone(s.status, false)}`);
  const repos = meta.children[1] as HTMLElement;
  setText(repos, s.repos.join(", "));
  repos.hidden = s.repos.length === 0;
  const age = meta.children[2] as HTMLElement;
  const words = rowAge(s, now);
  setText(age, words);
  age.hidden = words === "";
}

/** Draw the list screen. */
export function renderList(refs: Refs, l: ListState, now: number): void {
  const doc = refs.list.ownerDocument;
  refs.sessions.hidden = false;
  refs.logBox.hidden = true;
  refs.status.hidden = true;
  refs.repos.hidden = true;
  refs.pulls.hidden = true;
  refs.back.hidden = true;
  refs.refresh.hidden = false;
  refs.earlier.hidden = true;
  setText(refs.title, "Kiro sessions");

  const stop = listStopFor(l, now);
  const note = listNotice(l, stop);
  setText(refs.notice, note);
  refs.notice.hidden = note === "";
  refs.notice.classList.toggle("bad", stop?.kind === "failed");

  sync(
    refs.list,
    l.rows,
    (s) => s.id,
    () => makeRow(doc),
    (li, s) => drawRow(li, s, now),
  );

  const listNote = listNoteFor(l);
  setText(refs.listNote, listNote);
  refs.listNote.hidden = listNote === "";

  // "Load more" is there when the last round left a page unread, and not while the list
  // is stopped for failures: Refresh is what the notice offers then.
  refs.more.hidden = l.cursor === null || stop?.kind === "failed";
  // It stays enabled while a round runs, so that a person on it keeps their focus: a click then
  // does nothing (loadedMore).
  setText(refs.more, l.round?.kind === "more" || l.moreNow ? "Loading\u2026" : "Load more");

  if (l.lastReadEndAt !== null) {
    setText(refs.fresh, `Updated ${ago(now - l.lastReadEndAt)}`);
  } else {
    setText(refs.fresh, l.failures > 0 ? "Not read yet" : "Reading\u2026");
  }
}
