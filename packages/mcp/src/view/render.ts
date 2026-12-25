/**
 * Draws the state of the screen that follows one session.
 *
 * Everything that comes from a session is set as text (`textContent`), never as
 * markup: there is no `innerHTML` in this folder, and a test holds that (SV-25).
 * Addresses are built by pullUrl() from a link record and not taken from any text.
 *
 * Drawing keeps what it has already drawn: an element is made once per key and
 * only its text changes, so the person's place, selection and focus stay put while
 * rows come in.
 */

import { entryEnding, pullName, pullUrl, statusWords, turnSpan } from "./format.ts";
import { type Badge, freshness } from "./fresh.ts";
import { isBusy, type StopReason, stopFor } from "./schedule.ts";
import { cardOf, type Entry, type Row, titleOf, type ViewState } from "./state.ts";
import type { PullRef } from "./wire.ts";

/** The elements of the page's template, found once. */
export interface Refs {
  title: HTMLElement;
  status: HTMLElement;
  repos: HTMLElement;
  pulls: HTMLElement;
  notice: HTMLElement;
  logBox: HTMLElement;
  log: HTMLElement;
  jump: HTMLButtonElement;
  fresh: HTMLElement;
  earlier: HTMLElement;
  refresh: HTMLButtonElement;
  /** The way back from a session to the list. */
  back: HTMLButtonElement;
  /** The list of sessions, and what goes with it. */
  sessions: HTMLElement;
  list: HTMLElement;
  listNote: HTMLElement;
  more: HTMLButtonElement;
  /** A line that screen readers hear and nobody sees, for what happens to the list. */
  announce: HTMLElement;
  /** The log is at its end, so new rows scroll into view. False once the person scrolls up. */
  stick: boolean;
  /** The ids the list showed at the last draw, to tell which rows are new. Null before the first draw. */
  known: Set<string> | null;
  /** The ids that were shown when "Load more" was chosen, while it is under way. */
  moreFrom: Set<string> | null;
}

/** What drawing asks the page to do. */
export interface Handlers {
  /** Open an address in the browser, through the host. */
  openLink(url: string): void;
}

function need<T extends HTMLElement>(doc: Document, id: string): T {
  const el = doc.getElementById(id);
  if (!el) {
    throw new Error(`The page's template has no #${id}`);
  }
  return el as T;
}

/** Find the template's elements and wire the log's own behaviour. */
export function mount(doc: Document): Refs {
  const refs: Refs = {
    title: need(doc, "title"),
    status: need(doc, "status"),
    repos: need(doc, "repos"),
    pulls: need(doc, "pulls"),
    notice: need(doc, "notice"),
    logBox: need(doc, "logbox"),
    log: need(doc, "log"),
    jump: need(doc, "jump"),
    fresh: need(doc, "fresh"),
    earlier: need(doc, "earlier"),
    refresh: need(doc, "refresh"),
    back: need(doc, "back"),
    sessions: need(doc, "sessions"),
    list: need(doc, "list"),
    listNote: need(doc, "listnote"),
    more: need(doc, "more"),
    announce: need(doc, "announce"),
    stick: true,
    known: null,
    moreFrom: null,
  };
  refs.log.addEventListener("scroll", () => {
    refs.stick = atEnd(refs.log);
    if (refs.stick) {
      refs.jump.hidden = true;
    }
  });
  refs.jump.addEventListener("click", () => {
    refs.stick = true;
    refs.jump.hidden = true;
    refs.log.scrollTop = refs.log.scrollHeight;
    focusHere(refs.log, { preventScroll: true });
  });
  return refs;
}

/**
 * Move the keyboard focus to `target`, but only while the page has it. The page is a frame inside
 * the host: when the person has gone on to the chat, the page's own `activeElement` still names
 * the button they left, and a focus() from here would take the keyboard away from the chat in the
 * middle of their typing.
 */
export function focusHere(target: HTMLElement, options?: FocusOptions): void {
  if (target.ownerDocument.hasFocus()) {
    target.focus(options);
  }
}

const atEnd = (el: HTMLElement): boolean => el.scrollHeight - el.scrollTop - el.clientHeight < 24;

export function el<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  className: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag);
  node.className = className;
  if (text !== undefined) {
    node.textContent = text;
  }
  return node;
}

export function setText(node: Element, text: string): void {
  if (node.textContent !== text) {
    node.textContent = text;
  }
}

/**
 * Make a text node say `text`. When the text only grew, what is new is added to the node and
 * the part that was there stays, so a screen reader that follows the log hears what came and not
 * the whole text again.
 */
export function growText(node: Element, text: string): void {
  const first = node.firstChild;
  if (first && first === node.lastChild && first.nodeType === 3) {
    const had = (first as Text).data;
    if (had === text) {
      return;
    }
    if (text.startsWith(had)) {
      (first as Text).appendData(text.slice(had.length));
      return;
    }
  }
  setText(node, text);
}

export function setClass(node: Element, className: string): void {
  if (node.className !== className) {
    node.className = className;
  }
}

/**
 * Make `parent`'s children the items, in order. An item that is already there is
 * updated in place and the others are made. What is no longer in the list is removed.
 */
export function sync<T>(
  parent: Element,
  items: readonly T[],
  key: (item: T) => string,
  make: (item: T) => HTMLElement,
  update: (node: HTMLElement, item: T) => void,
): void {
  const have = new Map<string, HTMLElement>();
  for (const child of Array.from(parent.children)) {
    const k = (child as HTMLElement).dataset.key;
    if (k !== undefined) {
      have.set(k, child as HTMLElement);
    }
  }
  // What is no longer in the list goes first. Left until the end it would stay in the way: each
  // item after it would be moved to get past it, and a moved element loses the focus.
  const wanted = new Set(items.map(key));
  for (const [k, node] of have) {
    if (!wanted.has(k)) {
      node.remove();
      have.delete(k);
    }
  }
  let at: Element | null = parent.firstElementChild;
  for (const item of items) {
    const k = key(item);
    let node = have.get(k);
    if (node) {
      have.delete(k);
    } else {
      node = make(item);
      node.dataset.key = k;
    }
    update(node, item);
    if (node === at) {
      at = at.nextElementSibling;
    } else {
      parent.insertBefore(node, at);
    }
  }
}

/** A word of the step's status as a class, so that colour follows the meaning. */
function stepTone(status: string): string {
  switch (status) {
    case "completed":
      return "ok";
    case "failed":
      return "bad";
    case "in_progress":
    case "pending":
      return "active";
    default:
      return "other";
  }
}

const STEP_MARK: Record<string, string> = {
  ok: "\u2022",
  bad: "\u2022",
  active: "\u2026",
  other: "\u2022",
};

function drawRow(doc: Document, list: HTMLElement, rows: Row[]): void {
  // A text is keyed by its place among the texts of its turn, a step by its tool call's id.
  let said = 0;
  const keyed = rows.map((row) => ({
    row,
    key: row.kind === "step" ? `step:${row.id}` : `said:${said++}`,
  }));
  sync(
    list,
    keyed,
    (r) => r.key,
    (r) => {
      const li = el(doc, "li", `row ${r.row.kind}`);
      if (r.row.kind === "step") {
        li.append(el(doc, "span", "mark"), el(doc, "span", "what"), el(doc, "code", "cmd"));
        li.querySelector(".mark")?.setAttribute("aria-hidden", "true");
      } else {
        li.append(el(doc, "p", "text"), el(doc, "span", "cut"));
      }
      return li;
    },
    (li, { row }) => {
      if (row.kind === "step") {
        const tone = stepTone(row.status);
        setClass(li, `row step step-${tone}`);
        setText(li.children[0] as HTMLElement, STEP_MARK[tone] ?? "·");
        const what = li.children[1] as HTMLElement;
        // The title and the status are two texts in one line: the status is the host's word for it.
        const words = row.status
          ? `${row.title || "Step"} (${row.status.replaceAll("_", " ")})`
          : row.title || "Step";
        setText(what, words);
        const cmd = li.children[2] as HTMLElement;
        setText(cmd, row.command ?? "");
        cmd.hidden = !row.command;
      } else {
        growText(li.children[0] as HTMLElement, row.text);
        const cut = li.children[1] as HTMLElement;
        setText(cut, row.cut ? "The rest of this text is not shown." : "");
        cut.hidden = !row.cut;
      }
    },
  );
}

/** What the log needs to draw an entry that depends on the clock. */
interface Moment {
  sessionStatus: string;
  /** How a running turn is marked: see freshness(). */
  badge: Badge;
}

const RUNNING = "Running";
const RUNNING_NOT_LIVE = "Running, may be out of date";

function drawEntry(doc: Document, section: HTMLElement, entry: Entry, at: Moment): void {
  // The head: who began it and what was asked. GitHub's turns are marked.
  let head = section.querySelector<HTMLElement>(":scope > .turn-head");
  if (!head) {
    head = el(doc, "div", "turn-head");
    head.append(el(doc, "span", "who"), el(doc, "span", "asked"), el(doc, "span", "live"));
    const list = el(doc, "ol", "rows");
    section.append(head, list);
  }
  const list = section.querySelector<HTMLElement>(":scope > .rows") as HTMLElement;
  const ending = entryEnding(entry, at.sessionStatus);
  const running = !ending.over && ending.tone === "running";

  const whoEl = head.children[0] as HTMLElement;
  setText(whoEl, entry.startedBy === "github" ? "GitHub" : "You");
  setClass(whoEl, entry.startedBy === "github" ? "who github" : "who person");
  setText(head.children[1] as HTMLElement, entry.asked);
  const live = head.children[2] as HTMLElement;
  setLive(live, running, at.badge);
  setClass(section, `turn turn-${ending.tone}${entry.source === "queue" ? " queued" : ""}`);

  drawRow(doc, list, entry.rows);

  // The ending is added when the turn ends, so a screen reader hears it once, as it comes. A
  // prompt that waits or starts has its words from the start.
  let endEl = section.querySelector<HTMLElement>(":scope > .ending");
  if (ending.over || ending.tone === "neutral") {
    if (!endEl) {
      endEl = el(doc, "p", "ending");
      section.append(endEl);
    }
    const took = ending.over && entry.startedAt ? turnSpan(entry) : undefined;
    setText(endEl, took ? `${ending.words} (${took})` : ending.words);
    setClass(endEl, `ending tone-${ending.tone}`);
  } else if (endEl) {
    endEl.remove();
  }
}

/**
 * The badge of a running turn: "Running" with a pulse while the reads are on time and something
 * happens, "Running" without it while the turn is quiet or long, and "Running, may be out of date"
 * when the reads are late or failed.
 */
function setLive(badge: HTMLElement, running: boolean, kind: Badge): void {
  badge.hidden = !running;
  setText(badge, running ? (kind === "stale" ? RUNNING_NOT_LIVE : RUNNING) : "");
  setClass(badge, running && kind !== "live" ? `live ${kind}` : "live");
}

function drawLog(doc: Document, refs: Refs, s: ViewState, now: number): void {
  const card = cardOf(s);
  const at: Moment = { sessionStatus: s.session?.status ?? "", badge: freshness(s, now).badge };

  type Item =
    | { kind: "orphans"; rows: Row[]; key: string }
    | { kind: "entry"; entry: Entry; key: string }
    | { kind: "empty"; key: string }
    | { kind: "omitted"; key: string };
  const items: Item[] = [];
  if (card.orphans.length > 0) {
    items.push({ kind: "orphans", rows: card.orphans, key: "turn:none" });
  }
  for (const entry of card.entries) {
    items.push({ kind: "entry", entry, key: `turn:${entry.id}` });
  }
  if (card.omitted > 0) {
    items.push({ kind: "omitted", key: "omitted" });
  }
  if (items.length === 0 && s.session !== null) {
    items.push({ kind: "empty", key: "empty" });
  }

  sync(
    refs.log,
    items,
    (i) => i.key,
    (i) =>
      i.kind === "orphans" || i.kind === "entry"
        ? el(doc, "section", "turn")
        : el(doc, "p", "empty"),
    (node, i) => {
      switch (i.kind) {
        case "orphans": {
          drawOrphans(doc, node, i.rows);
          break;
        }
        case "entry":
          drawEntry(doc, node, i.entry, at);
          break;
        case "omitted":
          setText(
            node,
            `${card.omitted} more queued ${card.omitted === 1 ? "prompt is" : "prompts are"} not shown.`,
          );
          break;
        case "empty":
          setText(node, isBusy(s) ? "Waiting for the first step." : "No activity to show.");
          break;
      }
    },
  );
}

/** Rows that belong to no turn that is known: a list without a head. */
function drawOrphans(doc: Document, section: HTMLElement, rows: Row[]): void {
  let list = section.querySelector<HTMLElement>(":scope > .rows");
  if (!list) {
    list = el(doc, "ol", "rows");
    section.append(list);
  }
  setClass(section, "turn");
  drawRow(doc, list, rows);
}

function pullItems(s: ViewState): Array<{ key: string; ref: PullRef; rel: string }> {
  const out: Array<{ key: string; ref: PullRef; rel: string }> = [];
  for (const ref of s.record?.links ?? []) {
    out.push({ key: `link:${pullName(ref)}`, ref, rel: "Linked" });
  }
  for (const ref of s.record?.waits ?? []) {
    out.push({ key: `wait:${pullName(ref)}`, ref, rel: "Waiting for" });
  }
  return out;
}

function drawPulls(doc: Document, refs: Refs, s: ViewState, on: Handlers): void {
  const items = s.session?.status === "deleted" ? [] : pullItems(s);
  refs.pulls.hidden = items.length === 0;
  sync(
    refs.pulls,
    items,
    (i) => i.key,
    () => {
      const li = el(doc, "li", "pull");
      li.append(
        el(doc, "span", "rel"),
        doc.createTextNode(" "),
        el(doc, "span", "ref"),
        el(doc, "span", "state"),
      );
      return li;
    },
    (li, item) => {
      setText(li.children[0] as HTMLElement, item.rel);
      const slot = li.children[1] as HTMLElement;
      const name = pullName(item.ref);
      const url = pullUrl(item.ref);
      // The address comes from the record's repository and number. When they do not look like a
      // pull request there is no link, and the name is shown as text.
      let a = slot.firstElementChild as HTMLAnchorElement | null;
      if (url) {
        if (!a) {
          a = el(doc, "a", "");
          a.target = "_blank";
          a.rel = "noopener noreferrer";
          a.addEventListener("click", (e) => {
            e.preventDefault();
            const href = a?.dataset.url;
            if (href) {
              on.openLink(href);
            }
          });
          slot.textContent = "";
          slot.append(a);
        }
        if (a.dataset.url !== url) {
          a.dataset.url = url;
          a.href = url;
        }
        setText(a, name);
      } else {
        slot.textContent = name;
      }
      const st = li.children[2] as HTMLElement;
      const state =
        item.ref.prState && item.ref.prState !== "unknown" ? ` (${item.ref.prState})` : "";
      setText(st, state);
    },
  );
}

/** The words that say why nothing is being read, or that a read failed. Empty when all is well. */
export function noticeFor(s: ViewState, stop: StopReason | undefined): string {
  if (s.session?.status === "deleted") {
    return "This session was deleted.";
  }
  if (s.notFound) {
    return "This session cannot be found. It may have been deleted, or it belongs to another account.";
  }
  if (stop?.kind === "failed") {
    return `This session could not be read${s.error ? `: ${s.error.slice(0, 200)}` : ""}. Choose Refresh to try again.`;
  }
  if (s.failures > 0) {
    return "The last read failed. Trying again.";
  }
  if (stop?.kind === "quiet") {
    return "Stopped reading because nothing has changed for an hour. Touch the card or choose Refresh to read again.";
  }
  if (s.session?.deleting) {
    return "This session is being deleted.";
  }
  return "";
}

/** A read that has taken this long is said to be under way, on Refresh. */
export const SLOW_READ_MS = 1_000;

/** Refresh says that a read is under way when it takes long. */
export function setRefresh(refs: Refs, slow: boolean): void {
  setText(refs.refresh, slow ? "Refreshing\u2026" : "Refresh");
  refs.refresh.setAttribute("aria-busy", slow ? "true" : "false");
}

/** The parts that change with the clock and not with the data: the notice and the freshness. */
export function renderClock(refs: Refs, s: ViewState, now: number): void {
  const stop = stopFor(s, now);
  const note = noticeFor(s, stop);
  setText(refs.notice, note);
  refs.notice.hidden = note === "";
  const failedNote = stop?.kind === "failed" || s.notFound;
  refs.notice.classList.toggle("bad", failedNote || s.session?.status === "deleted");
  const fresh = freshness(s, now);
  setText(refs.fresh, fresh.text);
  // The mark of a running turn follows the clock too: it stops pulsing when the turn goes quiet
  // or long, and says "may be out of date" when the reads are late, between two draws of the log.
  for (const badge of Array.from(refs.log.querySelectorAll<HTMLElement>(".live"))) {
    if (!badge.hidden) {
      setLive(badge, true, fresh.badge);
    }
  }
  setRefresh(refs, s.readSince !== null && now - s.readSince >= SLOW_READ_MS);
  const earlier = s.earlier && s.session?.status !== "deleted";
  setText(refs.earlier, earlier ? "Earlier activity is in Kiro Web." : "");
  refs.earlier.hidden = !earlier;
}

/**
 * Empty what a session left on the screen, before another one is drawn. The page draws
 * into the same elements for every session, and keeps what it drew for the one before.
 */
export function clearSession(refs: Refs): void {
  refs.log.replaceChildren();
  refs.pulls.replaceChildren();
  refs.stick = true;
  refs.jump.hidden = true;
  refs.log.scrollTop = 0;
  refs.moreFrom = null;
  refs.known = null;
}

/** Draw the whole screen of a session. */
export function renderSession(refs: Refs, s: ViewState, now: number, on: Handlers): void {
  const doc = refs.log.ownerDocument;
  refs.sessions.hidden = true;
  refs.refresh.hidden = false;
  const deleted = s.session?.status === "deleted";
  const gone = deleted || s.notFound;

  setText(refs.title, s.notFound && !deleted ? "Session not found" : titleOf(s));

  const status = s.session ? statusWords(s.session.status, s.session.deleting) : "";
  setText(refs.status, status);
  refs.status.hidden = status === "" || (s.notFound && !deleted);
  const tone = s.session ? statusTone(s.session.status, s.session.deleting) : "neutral";
  setClass(refs.status, `status tone-${tone}`);

  const repos = s.record?.repos.join(", ") ?? "";
  setText(refs.repos, repos);
  refs.repos.hidden = repos === "" || deleted;

  drawPulls(doc, refs, s, on);

  refs.logBox.hidden = gone;
  if (!gone) {
    const before = refs.log.scrollHeight;
    drawLog(doc, refs, s, now);
    if (refs.stick) {
      refs.log.scrollTop = refs.log.scrollHeight;
    } else if (refs.log.scrollHeight > before) {
      refs.jump.hidden = false;
    }
  }
  renderClock(refs, s, now);
}

export function statusTone(status: string, deleting: boolean): string {
  if (deleting || status === "deleted" || status === "failed") {
    return "bad";
  }
  return status === "running" || status === "provisioning" || status === "awaiting_permission"
    ? "running"
    : "neutral";
}

/** Show one message in place of a session: before the page knows which, or when it has none. */
export function renderMessage(refs: Refs, title: string, message: string): void {
  setText(refs.title, title);
  refs.status.hidden = true;
  refs.repos.hidden = true;
  refs.pulls.hidden = true;
  refs.logBox.hidden = true;
  refs.sessions.hidden = true;
  refs.back.hidden = true;
  setText(refs.notice, message);
  refs.notice.hidden = message === "";
  refs.notice.classList.remove("bad");
  setText(refs.fresh, "");
  refs.earlier.hidden = true;
  refs.refresh.hidden = true;
}
