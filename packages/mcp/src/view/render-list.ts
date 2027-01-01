/**
 * Draws the state of the list of sessions.
 *
 * Text from sessions is set as text, as everywhere in this folder (render.ts). A row is
 * one button, and the rows are kept between draws (one element per session id), so the
 * person's focus stays on the row they are on while the list is read again.
 */

import { ago, statusWords } from "./format.ts";
import { type IconKind, sparkIcon, statusIcon } from "./icons.ts";
import type { ListState } from "./list.ts";
import {
  el,
  focusHere,
  type Refs,
  SLOW_READ_MS,
  setClass,
  setRefresh,
  setText,
  statusTone,
  sync,
} from "./render.ts";
import { FAILURES_TO_STOP, listStopFor, type StopReason } from "./schedule.ts";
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
 *
 * A running session has none: its record is written at the start and the end of a turn and not
 * with each event, so "Updated 20 minutes ago" beside "Running" would say that a session that
 * works all the time is stuck. The list carries no time of the last event.
 */
export function rowAge(s: ListedSession, now: number): string {
  if (s.status === "running") {
    return "";
  }
  const at = s.updatedAt ? Date.parse(s.updatedAt) : Number.NaN;
  return Number.isFinite(at) ? `Updated ${ago(now - at)}` : "";
}

/**
 * The age as the row's accessible name says it: in minutes, never in seconds, so that the name of
 * a row written to a moment ago does not change at every draw of the clock.
 */
export function rowAgeName(s: ListedSession, now: number): string {
  if (s.status === "running") {
    return "";
  }
  const at = s.updatedAt ? Date.parse(s.updatedAt) : Number.NaN;
  if (!Number.isFinite(at)) {
    return "";
  }
  return now - at < 60_000 ? "Updated less than a minute ago" : `Updated ${ago(now - at)}`;
}

/** The name a screen reader gives the row's button: what it opens, then what the row shows. */
function rowName(s: ListedSession, now: number): string {
  const parts = [
    `Open session ${titleOfListed(s)}`,
    statusWords(s.status, false),
    s.repos.join(", "),
    rowAgeName(s, now),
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

/**
 * How loud the notice is: "bad" when the list stopped for failures, "warn" while a failed read is
 * being tried again, and "" for what is only said (info).
 */
export function listNoticeTone(l: ListState, stop: StopReason | undefined): "bad" | "warn" | "" {
  if (stop?.kind === "failed") {
    return "bad";
  }
  return l.failures > 0 ? "warn" : "";
}

/** The line at the bottom of the list: when it was last read, and whether the last read failed. */
export function listFreshness(l: ListState, now: number): string {
  if (l.lastRoundAt === null) {
    return l.failures > 0 ? "Not read yet" : "Reading\u2026";
  }
  const read = `Read ${ago(now - l.lastRoundAt)}`;
  if (l.failures > 0) {
    return `${read}, the last read failed`;
  }
  return listStopFor(l, now)?.kind === "quiet" ? `${read}, not reading now` : read;
}

/** What the list says when there is nothing to show and the whole list was read (spec section 5). */
export const EMPTY_LIST =
  "No Kiro sessions yet. Ask your assistant to launch one, and it will show up here.";

/** What the list says about itself when it has no rows to say it, or stopped before the end. */
export function listNoteFor(l: ListState): string {
  if (!l.loaded) {
    return "";
  }
  if (l.rows.length === 0) {
    return l.cutShort
      ? `No sessions among the newest ${l.scanned}. Choose Load more to look further.`
      : EMPTY_LIST;
  }
  return l.cutShort
    ? `Stopped after looking through ${l.scanned} sessions. Choose Load more to go on.`
    : "";
}

/**
 * How a session's status looks in its row: the glyph in the orb and the class that colors the row
 * (the urgency edge, and how loud the word is). A status the page does not know, or a deleted one,
 * is the quiet dot, and never an error.
 */
export function orbFor(status: string): { icon: IconKind; tone: string } {
  switch (status) {
    case "running":
      return { icon: "spark", tone: "srow-running" };
    case "awaiting_permission":
      return { icon: "shield", tone: "srow-urgent-warn" };
    case "failed":
      return { icon: "cross", tone: "srow-urgent-bad" };
    case "provisioning":
      return { icon: "spinner", tone: "srow-starting" };
    case "idle":
      return { icon: "dot", tone: "srow-idle" };
    default:
      return { icon: "dot", tone: "srow-other" };
  }
}

/** A row: the orb, then the title above a line of status, repositories and age. */
function makeRow(doc: Document): HTMLElement {
  const li = el(doc, "li", "session");
  const button = el(doc, "button", "srow");
  button.type = "button";
  const orb = el(doc, "span", "sorb");
  orb.setAttribute("aria-hidden", "true");
  const body = el(doc, "span", "sbody");
  const title = el(doc, "span", "stitle");
  const meta = el(doc, "span", "smeta");
  meta.append(el(doc, "span", "sstatus"), el(doc, "span", "srepos"), el(doc, "span", "sage"));
  body.append(title, meta);
  button.append(orb, body);
  li.append(button);
  return li;
}

function drawRow(li: HTMLElement, s: ListedSession, now: number): void {
  const doc = li.ownerDocument;
  const button = li.children[0] as HTMLButtonElement;
  button.dataset.id = s.id;
  const name = rowName(s, now);
  if (button.getAttribute("aria-label") !== name) {
    button.setAttribute("aria-label", name);
  }
  const look = orbFor(s.status);
  setClass(button, `srow ${look.tone}`);
  // The glyph is replaced only when the status changed it, so that a read that changes nothing
  // touches nothing.
  const orb = button.children[0] as HTMLElement;
  if (orb.dataset.icon !== look.icon) {
    orb.dataset.icon = look.icon;
    orb.replaceChildren(statusIcon(doc, look.icon));
  }
  const body = button.children[1] as HTMLElement;
  setText(body.children[0] as HTMLElement, titleOfListed(s));
  const meta = body.children[1] as HTMLElement;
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

/**
 * The line about the list. The sentence of an empty list comes with a small spark, and is drawn
 * once: a read that changes nothing touches nothing. Any other note is text alone.
 */
function drawListNote(note: HTMLElement, text: string, welcome: boolean): void {
  const doc = note.ownerDocument;
  if (!welcome) {
    if (note.dataset.welcome !== undefined) {
      delete note.dataset.welcome;
      note.className = "empty";
      note.replaceChildren();
    }
    setText(note, text);
    return;
  }
  if (note.dataset.welcome === undefined) {
    note.dataset.welcome = "";
    note.className = "empty welcome";
    const orb = el(doc, "span", "sorb");
    orb.setAttribute("aria-hidden", "true");
    orb.append(sparkIcon(doc));
    note.replaceChildren(orb, el(doc, "span", "welcome-text"));
  }
  setText(note.children[1] as HTMLElement, text);
}

const sessions = (n: number): string => `${n} ${n === 1 ? "session" : "sessions"}`;

/** What the list asks the screen to do after a draw of its rows. */
export interface Follow {
  /** The ids that a "Load more" adds to, while it is under way. */
  moreFrom: Set<string> | null;
  /** The ids shown at the last draw. Null before the first. */
  known: Set<string> | null;
  /**
   * Put the keyboard focus here if it is in the page and on nothing that is still there: a row
   * id, "title", or "refresh".
   */
  focus?: string;
  /** What screen readers are told, once. */
  announce?: string;
}

const newSessions = (n: number): string => `${n} new ${n === 1 ? "session" : "sessions"}.`;

/**
 * The rows that are new at the top: not shown before, and above the lowest row that was. A
 * refresh reads whole pages, so it can also bring rows below the last one shown, which are older
 * and not news.
 */
function newAtTop(known: Set<string> | null, ids: readonly string[]): string[] {
  if (known === null) {
    return [];
  }
  let lowest = -1;
  for (const [index, id] of ids.entries()) {
    if (known.has(id)) {
      lowest = index;
    }
  }
  const above = lowest < 0 ? ids : ids.slice(0, lowest);
  return above.filter((id) => !known.has(id));
}

/**
 * What a person needs to be told when the rows change under them, once and briefly: where the
 * keyboard focus goes when "Load more" has loaded, and a line about new rows and about loading
 * having ended.
 *
 * The rows that a "Load more" adds to are those shown when its round is about to start: after the
 * click, or after the refresh that was under way when it came, whose new sessions are announced
 * as such and are not counted as loaded. When the round ends the button may go away, and the focus
 * on it would fall to the page: it goes to the first loaded row, or to the last row when none came.
 * When the round fails, the focus stays on the button, or goes to Refresh when the list stopped.
 */
export function followList(
  before: Pick<Follow, "moreFrom" | "known">,
  l: ListState,
  ids: readonly string[],
): Follow {
  const busy = l.reading || l.round !== null || l.moreNow || l.moreAfter;
  const loadingMore = l.round?.kind === "more" || l.moreNow || l.moreAfter;
  let { moreFrom, known } = before;

  if (!l.reading && l.round === null && l.moreNow) {
    // The round of "Load more" is about to start, from the rows shown now.
    const fresh = newAtTop(known, ids);
    return {
      moreFrom: new Set(ids),
      known: new Set(ids),
      ...(fresh.length > 0 ? { announce: newSessions(fresh.length) } : {}),
    };
  }
  if (loadingMore && moreFrom === null) {
    moreFrom = new Set(ids);
  }
  if (moreFrom !== null && !busy) {
    const old = moreFrom;
    if (l.failures > 0) {
      return {
        moreFrom: null,
        known: new Set(ids),
        ...(l.failures >= FAILURES_TO_STOP ? { focus: "refresh" } : {}),
      };
    }
    // A refresh that ran before the round brings new sessions at the top, and a refresh that read
    // to the end leaves no round: those are news, and are not counted as loaded.
    const top = new Set(newAtTop(known, ids));
    const loaded = ids.filter((id) => !old.has(id) && !top.has(id));
    const said = loaded.length > 0 ? `${sessions(loaded.length)} loaded.` : "No more sessions.";
    return {
      moreFrom: null,
      known: new Set(ids),
      focus: loaded[0] ?? ids.at(-1) ?? "title",
      announce: top.size > 0 ? `${newSessions(top.size)} ${said}` : said,
    };
  }
  if (!l.loaded || busy) {
    return { moreFrom, known };
  }
  const fresh = newAtTop(known, ids);
  return {
    moreFrom,
    known: new Set(ids),
    ...(fresh.length > 0 ? { announce: newSessions(fresh.length) } : {}),
  };
}

function followUp(refs: Refs, l: ListState): void {
  const doc = refs.list.ownerDocument;
  const out = followList(
    refs,
    l,
    l.rows.map((r) => r.id),
  );
  refs.moreFrom = out.moreFrom;
  refs.known = out.known;
  if (out.focus !== undefined) {
    const active = doc.activeElement;
    // Only a focus that has fallen to the page, or is on the button that is going away, is moved.
    if (active === null || active === doc.body || active === refs.more) {
      const row = Array.from(refs.list.querySelectorAll<HTMLElement>("button.srow")).find(
        (b) => b.dataset.id === out.focus,
      );
      focusHere(out.focus === "refresh" ? refs.refresh : (row ?? refs.title));
    }
  }
  if (out.announce !== undefined) {
    // The same words again are cleared first, or a screen reader would take them for no change.
    if (refs.announce.textContent === out.announce) {
      refs.announce.textContent = "";
    }
    refs.announce.textContent = out.announce;
  }
}

/** What says that a read of the list is under way: Refresh, after a read has taken long. */
export function renderListReading(refs: Refs, l: ListState, now: number): void {
  setRefresh(refs, l.readSince !== null && now - l.readSince >= SLOW_READ_MS);
}

/** Draw the list screen. */
export function renderList(refs: Refs, l: ListState, now: number): void {
  const doc = refs.list.ownerDocument;
  refs.card.classList.remove("boxed");
  refs.sessions.hidden = false;
  refs.logBox.hidden = true;
  refs.compose.hidden = true;
  // The line about the box stands outside it, below the footer: it goes with the box.
  refs.composeNote.hidden = true;
  refs.status.hidden = true;
  refs.statusIcon.hidden = true;
  refs.repos.hidden = true;
  refs.pr.root.hidden = true;
  refs.back.hidden = true;
  refs.refresh.hidden = false;
  refs.earlier.hidden = true;
  setText(refs.title, "Kiro sessions");

  const stop = listStopFor(l, now);
  const note = listNotice(l, stop);
  setText(refs.notice, note);
  refs.notice.hidden = note === "";
  const tone = listNoticeTone(l, stop);
  refs.notice.classList.toggle("bad", tone === "bad");
  refs.notice.classList.toggle("warn", tone === "warn");

  sync(
    refs.list,
    l.rows,
    (s) => s.id,
    () => makeRow(doc),
    (li, s) => drawRow(li, s, now),
  );

  const listNote = listNoteFor(l);
  drawListNote(refs.listNote, listNote, l.loaded && l.rows.length === 0 && !l.cutShort);
  refs.listNote.hidden = listNote === "";

  followUp(refs, l);

  // "Load more" is there when the last round left a page unread, and not while the list
  // is stopped for failures: Refresh is what the notice offers then.
  refs.more.hidden = l.cursor === null || stop?.kind === "failed";
  // It stays enabled while a round runs, so that a person on it keeps their focus: a click then
  // does nothing (loadedMore).
  const loadingMore = l.round?.kind === "more" || l.moreNow || l.moreAfter;
  setText(refs.more, loadingMore ? "Loading\u2026" : "Load more");
  refs.more.setAttribute("aria-busy", loadingMore ? "true" : "false");
  renderListReading(refs, l, now);

  setText(refs.fresh, listFreshness(l, now));
}
