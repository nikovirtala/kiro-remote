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

import { discussMessage, isDeleting, type Offer, offered, sendLabel } from "./actions/index.ts";
import { composeFacts } from "./compose.ts";
import { DISCUSS_WORDS, type Discuss, type DiscussWord } from "./discuss.ts";
import { el, focusedIn, growText, keepFocus, setClass, setText, sync } from "./dom.ts";
import { askedWords, entryEnding, statusWords, turnSpan } from "./format.ts";
import { type Badge, freshness } from "./fresh.ts";
import {
  branchIcon,
  checkIcon,
  chevronIcon,
  collapseIcon,
  expandIcon,
  type IconKind,
  statusIcon,
} from "./icons.ts";
import { clearDelete, type DeleteRefs, mountDelete, renderDelete } from "./render-delete.ts";
import { clearPulls, mountPulls, type PullRefs, renderPulls } from "./render-pulls.ts";
import { isBusy, type StopReason, stopFor } from "./schedule.ts";
import { cardOf, type Entry, type Follow, type Row, titleOf, type ViewState } from "./state.ts";
import type { Surface } from "./surface.ts";

export { el, growText, setClass, setText, sync } from "./dom.ts";

/** The elements of the page's template, found once. */
export interface Refs {
  /** The card. It has the class `boxed` while the page offers the follow-up box. */
  card: HTMLElement;
  title: HTMLElement;
  /** Holds the title and, over its second line, the disclosure that opens a title of more than two lines. */
  titleSlot: HTMLElement;
  titleMore: HTMLDetailsElement;
  /** The glyph of the status, drawn before the word, so that the word stays alone in `status`. */
  statusIcon: HTMLElement;
  status: HTMLElement;
  repos: HTMLElement;
  /** Pull requests: the panel, the changes under way and the list. */
  pr: PullRefs;
  /** The delete: the last part of the page. */
  del: DeleteRefs;
  notice: HTMLElement;
  logBox: HTMLElement;
  log: HTMLElement;
  jump: HTMLButtonElement;
  fresh: HTMLElement;
  earlier: HTMLElement;
  refresh: HTMLButtonElement;
  /** The way back from a session to the list. */
  back: HTMLButtonElement;
  /** Full screen and back, offered only where the host lists full screen. */
  fullscreen: HTMLButtonElement;
  /** The list of sessions, and what goes with it. */
  sessions: HTMLElement;
  list: HTMLElement;
  listNote: HTMLElement;
  more: HTMLButtonElement;
  /** A line that screen readers hear and nobody sees, for what happens to the list and to a follow-up. */
  announce: HTMLElement;
  /** The follow-up box: its section, the text, Send, Copy, the hint about the keys and the line under the box. */
  compose: HTMLElement;
  composeText: HTMLTextAreaElement;
  composeSend: HTMLButtonElement;
  /** The words of Send: the one label that is shown, in a span so that the button can be sized by the longest. */
  composeLabel: HTMLElement;
  composeCopy: HTMLButtonElement;
  composeHint: HTMLElement;
  composeNote: HTMLElement;
  /**
   * The first reads of this session failed, so the card is laid out as one that has nothing to
   * show: no log, no box, and the notice under the title. It stays so until a read answers, so that
   * Refresh does not move the card back and forth while it tries again.
   */
  unread: boolean;
  /** The last thing the person did with a follow-up was to discard one that was not confirmed. */
  discarded: boolean;
  /** What was announced for each follow-up, by click id, so that each state is said once. Null before the first draw of a session. */
  announced: Map<string, string> | null;
  /** The log is at its end, so new rows scroll into view. False once the person scrolls up. */
  stick: boolean;
  /** The ids the list showed at the last draw, to tell which rows are new. Null before the first draw. */
  known: Set<string> | null;
  /** The ids that were shown when "Load more" was chosen, while it is under way. */
  moreFrom: Set<string> | null;
  /**
   * What takes a click on **Discuss in chat**. Null while the host is not known to take messages
   * (SV-22): the page then draws no button.
   */
  discuss: Discuss | null;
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
    card: need(doc, "card"),
    title: need(doc, "title"),
    titleSlot: need(doc, "title-slot"),
    titleMore: need(doc, "title-more"),
    statusIcon: need(doc, "status-icon"),
    status: need(doc, "status"),
    repos: need(doc, "repos"),
    pr: mountPulls(doc),
    del: mountDelete(doc),
    notice: need(doc, "notice"),
    logBox: need(doc, "logbox"),
    log: need(doc, "log"),
    jump: need(doc, "jump"),
    fresh: need(doc, "fresh"),
    earlier: need(doc, "earlier"),
    refresh: need(doc, "refresh"),
    back: need(doc, "back"),
    fullscreen: need(doc, "fullscreen"),
    sessions: need(doc, "sessions"),
    list: need(doc, "list"),
    listNote: need(doc, "listnote"),
    more: need(doc, "more"),
    announce: need(doc, "announce"),
    compose: need(doc, "compose"),
    composeText: need(doc, "compose-text"),
    composeSend: need(doc, "compose-send"),
    composeLabel: need(doc, "compose-send-label"),
    composeCopy: need(doc, "compose-copy"),
    composeHint: need(doc, "compose-hint"),
    composeNote: need(doc, "compose-note"),
    unread: false,
    discarded: false,
    announced: null,
    stick: true,
    known: null,
    moreFrom: null,
    discuss: null,
  };
  // Back is a chevron and the words, made here so that the template holds no SVG.
  const backIcon = el(doc, "span", "back-icon");
  setIcon(backIcon, "chevron", doc);
  refs.back.replaceChildren(backIcon, el(doc, "span", "back-text", "All sessions"));
  setIcon(refs.fullscreen, "expand", doc);
  // Send is as high and as wide as its longest label, whichever it shows, so that nothing below it
  // moves when its label changes, at any text size: the longest is drawn, unseen, in the same cell.
  // Copy text, which stands where Send stood once the box is locked, takes the same room.
  refs.compose.style.setProperty("--send-longest", JSON.stringify(longestSendLabel()));
  refs.titleMore.addEventListener("toggle", () => {
    refs.titleSlot.classList.toggle("whole", refs.titleMore.open);
  });
  // A disclosure that opens with Enter or Space closes with Escape, as a dialog does.
  refs.titleMore.addEventListener("keydown", (e) => {
    // Enter held down toggles it once: only a new press does again.
    if (e.repeat && (e.key === "Enter" || e.key === " ")) {
      e.preventDefault();
      return;
    }
    if (e.key === "Escape" && refs.titleMore.open) {
      refs.titleMore.open = false;
      refs.titleSlot.classList.remove("whole");
      (refs.titleMore.firstElementChild as HTMLElement | null)?.focus({ preventScroll: true });
    }
  });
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
 * Offer "More" when the title is cut: a title of more than two lines is clamped where the box is
 * laid out. The title's text is whole in the page, so a screen reader reads all of it; the
 * disclosure is for what is seen. Measured, so it follows the width and the size of the text.
 */
export function fitTitle(refs: Refs): void {
  const { title, titleMore } = refs;
  // The class follows `open` before anything is measured: the `toggle` event comes a moment later.
  refs.titleSlot.classList.toggle("whole", titleMore.open);
  let cut: boolean;
  if (titleMore.open) {
    // Whole: it is cut if it would be more than two lines.
    const line = Number.parseFloat(getComputedStyle(title).lineHeight);
    cut = Number.isFinite(line) && title.getBoundingClientRect().height > 2 * line + 2;
  } else {
    cut = title.scrollHeight > title.clientHeight + 1;
  }
  if (!cut && titleMore.open) {
    titleMore.open = false;
  }
  titleMore.hidden = !cut;
}

/** The longest of the words that Send says. */
function longestSendLabel(): string {
  return (["now", "after-turn", "after-queue"] as const)
    .map(sendLabel)
    .reduce((a, b) => (b.length > a.length ? b : a));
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

/** The glyph kinds of the card: the status icons, and the tick of a completed step. */
type Glyph = IconKind | "check" | "chevron" | "branch" | "expand" | "collapse";

function glyph(doc: Document, kind: Glyph): SVGSVGElement {
  switch (kind) {
    case "check":
      return checkIcon(doc);
    case "chevron":
      return chevronIcon(doc);
    case "branch":
      return branchIcon(doc);
    case "expand":
      return expandIcon(doc);
    case "collapse":
      return collapseIcon(doc);
    default:
      return statusIcon(doc, kind);
  }
}

/** Put the glyph in `host`, replacing the one that is there only when its kind changed. */
function setIcon(host: HTMLElement, kind: Glyph, doc: Document = host.ownerDocument): void {
  if (host.dataset.icon !== kind) {
    host.dataset.icon = kind;
    host.replaceChildren(glyph(doc, kind));
  }
}

const STEP_GLYPH: Record<string, Glyph> = {
  ok: "check",
  bad: "cross",
  active: "spinner",
  other: "dot",
};

/** The name that a screen reader gives the glyph of a step. Empty when the step has no status. */
export function stepLabel(status: string): string {
  switch (status) {
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "in_progress":
      return "running";
    default:
      return status.replaceAll("_", " ");
  }
}

/** The glyph kind of a header's status: a delete that is under way, and a deleted session, show the cross. */
export function statusGlyph(status: string, deleting: boolean): IconKind {
  if (deleting) {
    return "cross";
  }
  switch (status) {
    case "running":
      return "spark";
    case "awaiting_permission":
      return "shield";
    case "failed":
    case "deleted":
      return "cross";
    case "provisioning":
      return "spinner";
    default:
      return "dot";
  }
}

function setAttr(node: Element, name: string, value: string): void {
  if (node.getAttribute(name) !== value) {
    node.setAttribute(name, value);
  }
}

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
      } else {
        li.append(el(doc, "p", "text"), el(doc, "span", "cut"));
      }
      return li;
    },
    (li, { row }) => {
      if (row.kind === "step") {
        const tone = stepTone(row.status);
        setClass(li, `row step step-${tone}`);
        // The status is a glyph with a name for a screen reader, and never words after the title.
        const mark = li.children[0] as HTMLElement;
        setIcon(mark, STEP_GLYPH[tone] ?? "dot", doc);
        if (row.status) {
          setAttr(mark, "role", "img");
          setAttr(mark, "aria-label", stepLabel(row.status));
          mark.removeAttribute("aria-hidden");
        } else {
          mark.removeAttribute("role");
          mark.removeAttribute("aria-label");
          setAttr(mark, "aria-hidden", "true");
        }
        setText(li.children[1] as HTMLElement, row.title || "Step");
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
  /** What takes **Discuss in chat** for this session, or null when the card does not offer it. */
  discuss: { sessionId: string; of: Discuss; now: number } | null;
}

export const WORKING = "Kiro is working";
export const WORKING_NOT_LIVE = "Running, may be out of date";

/**
 * Whether the words of a prompt are drawn: not when a follow-up that is kept shows its whole text
 * below, and not when there is nothing to say, which would leave an empty bubble or gap.
 */
export function showsAsked(askedText: string, follow: Follow | null): boolean {
  return follow === null && askedText.trim() !== "";
}

function drawEntry(doc: Document, section: HTMLElement, entry: Entry, at: Moment): void {
  // The head: who began it and what was asked. GitHub's turns are marked.
  let head = section.querySelector<HTMLElement>(":scope > .turn-head");
  if (!head) {
    head = el(doc, "div", "turn-head");
    const who = el(doc, "span", "who");
    who.append(el(doc, "span", "who-icon"), el(doc, "span", "who-text"));
    head.append(who, el(doc, "span", "asked"));
    const list = el(doc, "ol", "rows");
    // "Kiro is working" is the last line of a running turn, after its rows.
    const live = el(doc, "div", "live");
    live.append(el(doc, "span", "live-dots"), el(doc, "span", "live-text"));
    live.firstElementChild?.setAttribute("aria-hidden", "true");
    live.firstElementChild?.append(
      el(doc, "span", "live-dot"),
      el(doc, "span", "live-dot"),
      el(doc, "span", "live-dot"),
    );
    section.append(head, list, live);
  }
  const list = section.querySelector<HTMLElement>(":scope > .rows") as HTMLElement;
  const ending = entryEnding(entry, at.sessionStatus);
  const running = !ending.over && ending.tone === "running";

  // A person's turn names its author for a screen reader only: the bubble says the rest. A turn
  // that GitHub started shows a pill with a branch glyph.
  const github = entry.startedBy === "github";
  const whoEl = head.children[0] as HTMLElement;
  const whoIcon = whoEl.children[0] as HTMLElement;
  whoIcon.hidden = !github;
  whoIcon.setAttribute("aria-hidden", "true");
  if (github) {
    setIcon(whoIcon, "branch", doc);
  }
  setText(whoEl.children[1] as HTMLElement, github ? "GitHub woke this session" : "You");
  setClass(whoEl, github ? "who github" : "who person sr-only");
  setClass(head, github ? "turn-head by-github" : "turn-head by-person");
  // A follow-up that is kept shows its whole text below, so the start of it is not said twice.
  const asked = head.children[1] as HTMLElement;
  const askedText = askedWords(entry.asked);
  setText(asked, askedText);
  asked.hidden = !showsAsked(askedText, entry.follow);
  const live = section.querySelector<HTMLElement>(":scope > .live") as HTMLElement;
  setLive(live, running, at.badge);
  setClass(section, `turn turn-${ending.tone}${entry.source === "queue" ? " queued" : ""}`);

  drawFollow(doc, section, entry.follow);
  drawRow(doc, list, entry.rows);

  // The ending is added when the turn ends, so a screen reader hears it once, as it comes. A
  // prompt that waits or starts has its words from the start. A follow-up that the queue has not
  // shown yet has none of its own, and one that failed says how in its own words.
  let endEl = section.querySelector<HTMLElement>(":scope > .ending");
  const silent = entry.local === true || entry.follow?.failed === true;
  if (!silent && (ending.over || ending.tone === "neutral")) {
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

  drawDiscuss(doc, section, at, ending.over && entry.source === "record" ? entry : null);
}

/** Whether the turn has text in the transcript: a step alone, or a turn that said nothing, has none. */
function saysSomething(entry: Entry): boolean {
  return entry.rows.some((r) => r.kind === "said" && r.text.trim() !== "");
}

/**
 * **Discuss in chat**, at the end of an ended turn that has text. It is made once for the turn and
 * only its words change, so a read every 3 seconds moves nothing and keeps the person's focus.
 * `entry` is null for a turn that does not take it.
 */
function drawDiscuss(doc: Document, section: HTMLElement, at: Moment, entry: Entry | null): void {
  let box = section.querySelector<HTMLElement>(":scope > .discuss");
  const discuss = at.discuss;
  if (
    !discuss ||
    !entry ||
    !saysSomething(entry) ||
    discussMessage(discuss.sessionId, entry.id) === null
  ) {
    box?.remove();
    return;
  }
  if (!box) {
    box = el(doc, "div", "discuss");
    // One button, in one place. Each of its words is drawn and one is seen, so that the button
    // keeps the size of the longest and nothing moves when it changes its words.
    const button = el(doc, "button", "btn");
    button.type = "button";
    button.dataset.discuss = "ask";
    for (const word of Object.keys(DISCUSS_WORDS) as DiscussWord[]) {
      const span = el(doc, "span", "dw", DISCUSS_WORDS[word]);
      span.dataset.word = word;
      button.append(span);
    }
    box.append(button);
  }
  if (box.parentElement !== section || section.lastElementChild !== box) {
    section.append(box);
  }
  const button = box.firstElementChild as HTMLButtonElement;
  const now = discuss.of.view(discuss.sessionId, entry.id, discuss.now);
  button.dataset.turn = entry.id;
  button.dataset.word = now.word;
  for (const span of Array.from(button.children) as HTMLElement[]) {
    setClass(span, span.dataset.word === now.word ? "dw on" : "dw");
  }
  // An inert button stays in the tab order, says what it says, and does nothing.
  button.setAttribute("aria-disabled", now.inert ? "true" : "false");
}

const OFFER_WORDS: Readonly<Record<Offer, string>> = {
  retry: "Try again",
  discard: "Discard",
  "send-again": "Send again",
  copy: "Copy text",
  dismiss: "Dismiss",
};

const FOLLOW_TONE = {
  neutral: "tone-neutral",
  ok: "tone-ok",
  warn: "tone-warn",
  bad: "tone-bad",
} as const;

/**
 * The part of an entry that is the person's follow-up: how it stands, its text as typed, what a
 * button does, and the buttons. Its changes are said once through the page's announcer, so the log
 * does not read them out as well.
 */
function drawFollow(doc: Document, section: HTMLElement, follow: Follow | null): void {
  let box = section.querySelector<HTMLElement>(":scope > .follow");
  if (!follow) {
    box?.remove();
    return;
  }
  if (!box) {
    box = el(doc, "div", "follow");
    box.setAttribute("aria-live", "off");
    const text = el(doc, "pre", "fu-text");
    text.tabIndex = 0;
    text.setAttribute("aria-label", "Text of your follow-up");
    box.append(
      el(doc, "p", "fu-words"),
      text,
      el(doc, "p", "fu-note"),
      el(doc, "p", "fu-detail"),
      el(doc, "div", "fu-buttons"),
    );
    section.querySelector(":scope > .turn-head")?.after(box);
  }
  const [words, text, note, detail, buttons] = Array.from(box.children) as [
    HTMLElement,
    HTMLElement,
    HTMLElement,
    HTMLElement,
    HTMLElement,
  ];
  setText(words, follow.words.words);
  setClass(words, `fu-words ${FOLLOW_TONE[follow.words.tone]}`);
  setText(text, follow.text);
  setText(note, follow.words.note ?? "");
  note.hidden = follow.words.note === null;
  setText(detail, follow.words.detail ? `The server said: ${follow.words.detail}` : "");
  detail.hidden = !follow.words.detail;
  sync(
    buttons,
    follow.words.offers.map((offer) => ({ offer, clickId: follow.clickId })),
    (b) => b.offer,
    (b) => {
      const button = el(doc, "button", "btn", OFFER_WORDS[b.offer]);
      button.type = "button";
      button.dataset.act = b.offer;
      return button;
    },
    (button, b) => {
      button.dataset.click = b.clickId;
      // A button that waits for another click to end is shown, says why in the note, and does nothing.
      button.setAttribute("aria-disabled", follow.words.held.includes(b.offer) ? "true" : "false");
    },
  );
}

/**
 * The line at the end of a running turn: "Kiro is working" with a wave of three dots while the
 * reads are on time and something happens, the same words with still dots while the turn is quiet
 * or long, and "Running, may be out of date" when the reads are late or failed.
 */
export function setLive(badge: HTMLElement, running: boolean, kind: Badge): void {
  badge.hidden = !running;
  setText(
    badge.children[1] as HTMLElement,
    running ? (kind === "stale" ? WORKING_NOT_LIVE : WORKING) : "",
  );
  setClass(badge, running && kind !== "live" ? `live ${kind}` : "live");
}

function drawLog(doc: Document, refs: Refs, s: ViewState, now: number): void {
  const card = cardOf(s);
  // A session that is gone, or is being deleted, has no transcript for the model to read (SV-48).
  const live =
    s.session !== null &&
    !s.notFound &&
    s.session.status !== "deleted" &&
    !s.session.deleting &&
    !isDeleting(s.actions);
  const at: Moment = {
    sessionStatus: s.session?.status ?? "",
    badge: freshness(s, now).badge,
    discuss: refs.discuss && live ? { sessionId: s.sessionId, of: refs.discuss, now } : null,
  };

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
    // A follow-up keeps its place under one key from the click to the turn it becomes.
    items.push({
      kind: "entry",
      entry,
      key: entry.follow ? `follow:${entry.follow.clickId}` : `turn:${entry.id}`,
    });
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

/** A deleted session whose delete Kiro never confirmed (`deletedReason: "unconfirmed"`). */
export const DELETED_UNCONFIRMED =
  "This session was deleted here, but Kiro never confirmed it. It may still exist in Kiro Web.";

/** The words that say why nothing is being read, or that a read failed. Empty when all is well. */
export function noticeFor(s: ViewState, stop: StopReason | undefined): string {
  if (s.session?.status === "deleted") {
    return s.session.deletedReason === "unconfirmed"
      ? DELETED_UNCONFIRMED
      : "This session was deleted.";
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
  if (s.session?.deleting || isDeleting(s.actions)) {
    return "This session is being deleted.";
  }
  return "";
}

/**
 * How loud the notice is: "bad" for a session that is deleted, cannot be found or cannot be read,
 * "warn" while a failed read is being tried again, and "" for what is only said (info).
 */
export function noticeTone(s: ViewState, stop: StopReason | undefined): "bad" | "warn" | "" {
  if (stop?.kind === "failed" || s.notFound || s.session?.status === "deleted") {
    return "bad";
  }
  return s.failures > 0 ? "warn" : "";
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
  const tone = noticeTone(s, stop);
  refs.notice.classList.toggle("bad", tone === "bad");
  refs.notice.classList.toggle("warn", tone === "warn");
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

/** How long a check stands in a button after a copy or a queued send. */
export const CONFIRM_MS = 1_200;

/** Take a button's check away at once, and stop its timer. Safe where there is none. */
export function clearConfirm(button: HTMLElement): void {
  globalThis.clearTimeout(Number(button.dataset.confirmTimer));
  delete button.dataset.confirmTimer;
  button.classList.remove("confirming");
  for (const glyph of Array.from(button.querySelectorAll(".confirm-glyph"))) {
    glyph.remove();
  }
}

/**
 * Show a check in a button's own box for {@link CONFIRM_MS}: in the cell of its grid over the
 * hidden label (`inline` false, Send), or after the word in its label (`inline` true, Copy). It
 * restarts cleanly when it is already there, takes no room (the label's box is unchanged) and
 * says nothing to a screen reader: the button's words and the announcer do.
 */
export function flashConfirm(button: HTMLElement, inline: boolean): void {
  clearConfirm(button);
  const doc = button.ownerDocument;
  const glyph = el(doc, "span", "confirm-glyph");
  glyph.setAttribute("aria-hidden", "true");
  glyph.append(checkIcon(doc));
  const label = button.querySelector<HTMLElement>(".send-label");
  if (inline && label) {
    label.append(glyph);
  } else {
    button.append(glyph);
    button.classList.add("confirming");
  }
  button.dataset.confirmTimer = String(
    globalThis.setTimeout(() => clearConfirm(button), CONFIRM_MS),
  );
}

/**
 * Empty what a session left on the screen, before another one is drawn. The page draws
 * into the same elements for every session, and keeps what it drew for the one before.
 */
export function clearSession(refs: Refs): void {
  clearConfirm(refs.composeSend);
  refs.composeText.value = "";
  growBox(refs.composeText);
  refs.discarded = false;
  refs.announced = null;
  refs.log.replaceChildren();
  clearPulls(refs.pr);
  clearDelete(refs.del);
  refs.unread = false;
  refs.stick = true;
  refs.jump.hidden = true;
  delete refs.log.dataset.pad;
  refs.log.style.paddingBottom = "";
  refs.log.scrollTop = 0;
  refs.moreFrom = null;
  refs.known = null;
}

/** Draw the whole screen of a session. */
export function renderSession(refs: Refs, s: ViewState, now: number, on: Handlers): void {
  const doc = refs.log.ownerDocument;
  // The page that offers the box has a log of one height, and its notices and the line about the
  // box below the footer. It is taken to offer it until the first read says that it does not, so
  // that nothing moves when the first read comes. A page that does not offer it is laid out as it
  // was, except for the list of pull requests, which stands below the footer on every session's
  // page, so that it does not jump when a session loses its box.
  // A box that is kept to copy its text keeps the layout too, so that losing the box moves nothing.
  // A session whose first reads failed has nothing to keep a place for: the notice stands under
  // the title and nothing is laid out for a log or a box. That stays until a read answers.
  if (s.session !== null || s.notFound) {
    refs.unread = false;
  } else if (stopFor(s, now)?.kind === "failed") {
    refs.unread = true;
  }
  refs.card.classList.toggle(
    "boxed",
    (s.session === null && !s.notFound && !refs.unread) ||
      offered(s.actions).followUp ||
      refs.composeText.value !== "",
  );
  refs.sessions.hidden = true;
  refs.refresh.hidden = false;
  const deleted = s.session?.status === "deleted";
  const gone = deleted || s.notFound;

  setText(refs.title, s.notFound && !deleted ? "Session not found" : titleOf(s));
  fitTitle(refs);

  // A delete that the server has taken says so at once, before a read shows it.
  const deleting = s.session !== null && isDeleting(s.actions);
  const status = s.session ? statusWords(s.session.status, deleting) : "";
  setText(refs.status, status);
  refs.status.hidden = status === "" || (s.notFound && !deleted);
  const tone = s.session ? statusTone(s.session.status, deleting) : "neutral";
  setClass(refs.status, `status tone-${tone}`);
  refs.statusIcon.hidden = refs.status.hidden;
  setClass(refs.statusIcon, `status-icon tone-${tone}`);
  setIcon(refs.statusIcon, s.session ? statusGlyph(s.session.status, deleting) : "dot");

  const repos = s.record?.repos.join(", ") ?? "";
  setText(refs.repos, repos);
  refs.repos.hidden = repos === "" || deleted;

  // The button of the log that has the focus, and the entries after it: a draw that takes the
  // button away (Dismiss, Discard, or Try again, which makes its entry say "Sending") would drop
  // the focus to the start of the page.
  const active = focusedIn(doc, refs.log);
  const after = active ? entriesAfter(active) : [];

  renderPulls(doc, refs.pr, refs.announce, s, on);
  renderDelete(doc, refs.del, refs.announce, s);

  // A session that is gone shows no log, unless a follow-up of the person's is still on the card:
  // its text is kept there to copy.
  // A follow-up on the card, or text kept in the box, keeps the log's place.
  const kept = cardOf(s).entries.some((e) => e.follow !== null) || refs.composeText.value !== "";
  refs.logBox.hidden = (gone && !kept) || refs.unread;
  if (gone && !kept) {
    // Nothing of it stays on the card: not a row, and not the follow-up that was dismissed.
    refs.log.replaceChildren();
  }
  if (!gone || kept) {
    const before = refs.log.scrollHeight;
    const pad = Number(refs.log.dataset.pad ?? 0);
    drawLog(doc, refs, s, now);
    keepLogHeight(refs.log, before, pad);
    if (refs.stick) {
      refs.log.scrollTop = refs.log.scrollHeight;
    } else if (refs.log.scrollHeight > before) {
      refs.jump.hidden = false;
    }
  }
  renderCompose(refs, s);
  // The focus goes where Enter changes nothing: to the entry that comes next, or to the log. Not
  // to a button, which a second Enter would press, and not to the box, where Enter sends.
  keepFocus(doc, active, [entryTarget(after), refs.log, refs.title]);
  announceFollowUps(refs, s);
  renderClock(refs, s, now);
}

/**
 * A log that is scrolled keeps its height when a draw takes something away (Dismiss or Discard of
 * a follow-up at its end): the height that went stays as space at its end, so the rows above do
 * not move down under a finger or a pointer (SV-61). What arrives later fills that space first.
 */
function keepLogHeight(log: HTMLElement, before: number, pad: number): void {
  const change = log.scrollHeight - before;
  let next = pad;
  if (change < 0 && log.scrollTop > 0) {
    next = pad - change;
  } else if (change > 0) {
    next = Math.max(0, pad - change);
  }
  if (next !== pad) {
    log.dataset.pad = String(next);
    log.style.paddingBottom = next > 0 ? `${2 + next}px` : "";
  }
}

/** The entries of the log after the one that holds `from`, in order. */
function entriesAfter(from: HTMLElement): HTMLElement[] {
  const out: HTMLElement[] = [];
  for (
    let entry = from.closest("section.turn")?.nextElementSibling;
    entry;
    entry = entry.nextElementSibling
  ) {
    out.push(entry as HTMLElement);
  }
  return out;
}

/**
 * Where the focus goes in the first of `entries` that is still drawn: the text of its follow-up,
 * which takes the focus and does nothing on Enter, so that the next Tab reaches the follow-up's
 * first button; or else the entry itself, which takes the focus from the page only. Null when
 * none is left. The entry is then a group named by its head (who began the turn and what was
 * asked), so that a screen reader says where the focus is: a `section` without a name has a role
 * that may not be named. A turn that GitHub started after a follow-up is such an entry.
 */
function entryTarget(entries: HTMLElement[]): HTMLElement | null {
  const entry = entries.find((e) => e.isConnected && e.getClientRects().length > 0);
  if (!entry) {
    return null;
  }
  const text = entry.querySelector<HTMLElement>(":scope > .follow > .fu-text");
  if (text) {
    return text;
  }
  entry.tabIndex = -1;
  entry.setAttribute("role", "group");
  entry.setAttribute("aria-label", entryName(entry));
  return entry;
}

/** The name of an entry that takes the focus: the words of its head, or what it holds. */
function entryName(entry: HTMLElement): string {
  const head = entry.querySelector<HTMLElement>(":scope > .turn-head");
  const words = head
    ? Array.from(head.children)
        .filter((c) => !(c as HTMLElement).hidden)
        .map((c) => (c.textContent ?? "").trim())
        .filter((t) => t !== "")
    : [];
  return words.length > 0 ? `Turn: ${words.join(", ")}` : "Steps of the session";
}

export function statusTone(status: string, deleting: boolean): string {
  if (deleting || status === "deleted" || status === "failed") {
    return "bad";
  }
  if (status === "awaiting_permission") {
    return "warn";
  }
  return status === "running" || status === "provisioning" ? "running" : "neutral";
}

/** How long the card keeps the class of the one-shot expand, a little over its 200 ms. */
export const EXPAND_MS = 260;

/**
 * Lay the card out for where the host shows it (`surface.ts`): the classes that let the log fill a
 * container of its own height, and the header's toggle with the words and the icon of the mode it
 * asks for. Each write happens only when the value differs, so a host context that repeats itself
 * touches nothing.
 */
export function renderSurface(refs: Refs, surface: Surface): void {
  const root = refs.card.ownerDocument.documentElement;
  root.classList.toggle("full-height", surface.fullHeight);
  refs.card.classList.toggle("full-height", surface.fullHeight);
  refs.card.classList.toggle("fullscreen", surface.fullscreen);
  refs.card.classList.toggle("has-fs", surface.toggle !== null);
  refs.fullscreen.hidden = surface.toggle === null;
  setIcon(refs.fullscreen, surface.fullscreen ? "collapse" : "expand");
  const words = surface.fullscreen ? "Exit full screen" : "Expand to full screen";
  if (refs.fullscreen.getAttribute("aria-label") !== words) {
    refs.fullscreen.setAttribute("aria-label", words);
  }
  const pressed = String(surface.fullscreen);
  if (refs.fullscreen.getAttribute("aria-pressed") !== pressed) {
    refs.fullscreen.setAttribute("aria-pressed", pressed);
  }
}

/**
 * In a container of a fixed height (`full-height`): the height that the log, or the list, takes so
 * that the footer stands at the container's bottom, as `--fill-log` and `--fill-list` on the card.
 * It is measured from the parts above the footer only, so a part below it that opens or closes
 * gives the same value, and a second call gives what the first did. Inline, both are removed.
 */
export function fillHeight(refs: Refs): void {
  const card = refs.card;
  let log = "";
  let list = "";
  const view = card.ownerDocument.defaultView;
  const foot = card.querySelector("footer.foot");
  if (card.classList.contains("full-height") && view && foot) {
    const pad =
      Number.parseFloat(view.getComputedStyle(card.ownerDocument.body).paddingBottom) || 0;
    // Where the footer ends on the page, whatever the page has scrolled, against the container's bottom.
    const slack = view.innerHeight - pad - (foot.getBoundingClientRect().bottom + view.scrollY);
    const room = (part: HTMLElement) =>
      part.getClientRects().length > 0 ? `${Math.floor(part.offsetHeight + slack)}px` : "";
    log = room(refs.log);
    list = room(refs.list);
  }
  // Written only when it differs, so that a call that finds the same room touches nothing.
  if (card.style.getPropertyValue("--fill-log") !== log) {
    // A log that followed its end keeps following it when its height changes.
    const stick = refs.stick;
    card.style.setProperty("--fill-log", log);
    if (stick) {
      refs.log.scrollTop = refs.log.scrollHeight;
      refs.stick = true;
    }
  }
  if (card.style.getPropertyValue("--fill-list") !== list) {
    card.style.setProperty("--fill-list", list);
  }
}

/** Show one message in place of a session: before the page knows which, or when it has none. */
export function renderMessage(refs: Refs, title: string, message: string): void {
  refs.card.classList.remove("boxed");
  setText(refs.title, title);
  fitTitle(refs);
  refs.status.hidden = true;
  refs.statusIcon.hidden = true;
  refs.repos.hidden = true;
  refs.pr.root.hidden = true;
  refs.del.root.hidden = true;
  refs.logBox.hidden = true;
  refs.compose.hidden = true;
  refs.composeNote.hidden = true;
  refs.sessions.hidden = true;
  refs.back.hidden = true;
  setText(refs.notice, message);
  refs.notice.hidden = message === "";
  refs.notice.classList.remove("bad", "warn");
  setText(refs.fresh, "");
  refs.earlier.hidden = true;
  refs.refresh.hidden = true;
}

/** The most the box grows to, in pixels, before it scrolls inside itself. */
const BOX_MAX_PX = 192;

/**
 * Make the box as tall as its text, up to a limit. It measures with the height taken away for a
 * moment, which can shorten the page and move what the person has scrolled to, so it puts the
 * page's and the box's own scroll back.
 */
export function growBox(box: HTMLTextAreaElement): void {
  const scroller = box.ownerDocument.scrollingElement;
  const page = scroller?.scrollTop ?? 0;
  const inside = box.scrollTop;
  // Without a height of its own the box is one row, or its minimum: that is its size for a text
  // of one line, so that the first letter typed does not change it by a fraction of a pixel.
  box.style.height = "";
  if (box.scrollHeight > box.clientHeight) {
    const border = box.offsetHeight - box.clientHeight;
    box.style.height = `${Math.min(box.scrollHeight + border, BOX_MAX_PX)}px`;
  }
  box.scrollTop = inside;
  if (scroller) {
    scroller.scrollTop = page;
  }
}

/**
 * Whether Enter sends. It does where there is a keyboard and a mouse, as in Claude's own box:
 * Enter sends and Shift+Enter adds a line. On a phone or tablet, where the pointer is a finger,
 * Return adds a line and the button sends. Ctrl or Cmd with Enter sends everywhere.
 */
export function enterSends(doc: Document): boolean {
  return doc.defaultView?.matchMedia("(pointer: fine) and (hover: hover)").matches === true;
}

const HINT_ENTER = "Enter sends. Shift+Enter adds a line.";
const HINT_RETURN = "Return adds a line. Use the button to send.";

/** Draw the follow-up box from the state and what is typed in it, and touch nothing the person is doing in it. */
export function renderCompose(refs: Refs, s: ViewState): void {
  const f = composeFacts(s, refs.composeText.value, refs.discarded);
  // Before the first read the box's place is kept, unseen and not usable, so that it does not push
  // the footer down when it comes: the card is laid out once, as a page that offers it.
  const pending = s.session === null && !s.notFound && !refs.unread;
  refs.compose.hidden = !(f.open || f.kept || pending);
  refs.compose.classList.toggle("pending", pending);
  refs.compose.inert = pending;
  // Locked, not disabled or replaced: the text stays selectable and the focus is not moved.
  if (refs.composeText.readOnly !== f.kept) {
    refs.composeText.readOnly = f.kept;
  }
  refs.composeSend.hidden = !(f.open || pending);
  setText(refs.composeLabel, f.label);
  refs.composeSend.setAttribute("aria-disabled", f.disabled ? "true" : "false");
  refs.composeCopy.hidden = !f.kept;
  const shown = f.open || pending;
  setText(
    refs.composeHint,
    shown ? (enterSends(refs.compose.ownerDocument) ? HINT_ENTER : HINT_RETURN) : "",
  );
  // The hint's row keeps its place while the text is kept, empty, so that Copy stands where Send stood.
  refs.composeHint.hidden = !(shown || f.kept);
  setText(refs.composeNote, f.note);
  refs.composeNote.hidden = f.note === "" || !(f.open || f.kept);
}

/**
 * Say each state of a follow-up once to a screen reader: sent, not sent, not confirmed, did not
 * run, started. What is on the card when a session is first drawn is not said.
 */
function announceFollowUps(refs: Refs, s: ViewState): void {
  const entries = cardOf(s).entries;
  const seen = refs.announced;
  const next = new Map<string, string>();
  let say: string | undefined;
  for (const c of s.actions.clicks) {
    if (c.action !== "send") {
      continue;
    }
    const follow = entries.find((e) => e.follow?.clickId === c.id)?.follow;
    const words =
      follow?.words.words ??
      (c.stage === "accepted" && c.followUp === "started"
        ? "Your follow-up has started."
        : undefined);
    if (words === undefined) {
      continue;
    }
    next.set(c.id, words);
    if (seen !== null && seen.get(c.id) !== words) {
      say = words;
    }
  }
  refs.announced = next;
  if (say !== undefined) {
    // The same words again are cleared first, or a screen reader would take them for no change.
    if (refs.announce.textContent === say) {
      refs.announce.textContent = "";
    }
    refs.announce.textContent = say;
  }
}
