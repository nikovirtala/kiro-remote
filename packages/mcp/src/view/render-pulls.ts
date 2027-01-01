/**
 * Draws the pull requests of a session below the footer: a closed panel with the field and the
 * two buttons that link and wait, the rows of what the session's record has, the lines that say
 * when nothing on GitHub wakes the session and when a merge is expected to delete it, and last
 * the one place for the one click on pull requests.
 *
 * One click on pull requests at a time (`pullOut`): while it is out or not confirmed, the other
 * buttons of this part wait. Only the record says that a link or a wait is there: the rows show
 * the record and nothing else, and what the click says ends once a read decides
 * (`Click.finished`). Everything that comes from a session or a pull request is set as text; the
 * address of a pull request is built from the record's repository and number by `pullUrl`, and
 * never from what was typed (SV-24).
 *
 * What a click, a read or an answer changes moves no button of this part: the line under the
 * field is one line, a row keeps its height when its pull request leaves the record, and what
 * becomes of a click stands last.
 */

import {
  type ActionsState,
  CLOSES_ON_MERGE,
  type ClickWords,
  canRetry,
  isBusy,
  isGone,
  isPullClick,
  LINK_MEANS,
  type Offer,
  offered,
  parsePr,
  prClickWords,
  prKey,
  prSaid,
  pullForm,
  pullOut,
  pullShown,
  WAIT_MEANS,
  wakeLine,
} from "./actions/index.ts";
import { el, focusedIn, keepFocus, setClass, setText, sync } from "./dom.ts";
import { pullName, pullUrl } from "./format.ts";
import { branchIcon, checkIcon, chevronIcon, crossIcon } from "./icons.ts";
import type { ViewState } from "./state.ts";
import type { PullRef } from "./wire.ts";

/** The elements of the pull request part of the template. */
export interface PullRefs {
  root: HTMLElement;
  panel: HTMLDetailsElement;
  summary: HTMLElement;
  field: HTMLInputElement;
  link: HTMLButtonElement;
  wait: HTMLButtonElement;
  hint: HTMLElement;
  linkMeans: HTMLElement;
  waitMeans: HTMLElement;
  list: HTMLElement;
  wake: HTMLElement;
  closes: HTMLElement;
  /** The one place for the one click, last in the part. */
  place: HTMLElement;
  placeWords: HTMLElement;
  placeNote: HTMLElement;
  placeDetail: HTMLElement;
  placeButtons: HTMLElement;
  /** The rows in the order they were first seen, with the last record entry of each. Kept until Refresh or until the session is left. */
  rows: Map<string, { kind: "link" | "wait"; ref: PullRef }>;
  /** Refresh was chosen: rows that have left the record go at the next draw. */
  forget: boolean;
  /** The click that came from the field: when it is accepted the field is emptied. */
  sent: string | null;
  /** What was said for each click, by click id, so that each state is said once. Null before the first draw of a session. */
  said: Map<string, string> | null;
}

function need<T extends HTMLElement>(doc: Document, id: string): T {
  const node = doc.getElementById(id);
  if (!node) {
    throw new Error(`The page's template has no #${id}`);
  }
  return node as T;
}

/** Find the template's elements of this part, and say what a link and a wait mean. */
export function mountPulls(doc: Document): PullRefs {
  const refs: PullRefs = {
    root: need(doc, "prs"),
    panel: need(doc, "pr-panel"),
    summary: need(doc, "pr-summary"),
    field: need(doc, "pr-field"),
    link: need(doc, "pr-link"),
    wait: need(doc, "pr-wait"),
    hint: need(doc, "pr-hint"),
    linkMeans: need(doc, "pr-link-means"),
    waitMeans: need(doc, "pr-wait-means"),
    list: need(doc, "pulls"),
    wake: need(doc, "pr-wake"),
    closes: need(doc, "pr-closes"),
    place: need(doc, "pr-place"),
    placeWords: need(doc, "pr-place-words"),
    placeNote: need(doc, "pr-place-note"),
    placeDetail: need(doc, "pr-place-detail"),
    placeButtons: need(doc, "pr-place-buttons"),
    rows: new Map(),
    forget: false,
    sent: null,
    said: null,
  };
  refs.summary.append(disclosureChevron(doc));
  setText(refs.linkMeans, LINK_MEANS);
  setText(refs.waitMeans, WAIT_MEANS);
  // The part can take the focus when nothing in it can: see `keepFocus`.
  refs.root.tabIndex = -1;
  // Enter held down on the line that opens the part changes nothing: only a new press toggles it.
  refs.summary.addEventListener("keydown", (e) => {
    if (e.repeat && (e.key === "Enter" || e.key === " ")) {
      e.preventDefault();
    }
  });
  return refs;
}

/** Forget what a session showed, before another one is drawn. */
export function clearPulls(refs: PullRefs): void {
  refs.list.replaceChildren();
  refs.placeButtons.replaceChildren();
  refs.rows = new Map();
  refs.forget = false;
  refs.sent = null;
  refs.said = null;
  refs.field.value = "";
  refs.panel.open = false;
}

/**
 * The trailing chevron of a disclosure's line: it points right when the part is closed and down when
 * it is open, turned at once by CSS (no animation), and says nothing to a screen reader.
 */
export function disclosureChevron(doc: Document): HTMLElement {
  const chevron = el(doc, "span", "disclosure-chevron");
  chevron.setAttribute("aria-hidden", "true");
  chevron.append(chevronIcon(doc));
  return chevron;
}

/** The comparison key of a record's pull request: `owner/repo#n` in lower case. */
function keyOfRef(ref: Pick<PullRef, "repo" | "number">): string {
  return pullName(ref).toLowerCase();
}

const OFFER_WORDS: Readonly<Partial<Record<Offer, string>>> = {
  retry: "Try again",
  discard: "Discard",
  dismiss: "Dismiss",
};

const TONE = {
  neutral: "tone-neutral",
  ok: "tone-ok",
  warn: "tone-warn",
  bad: "tone-bad",
} as const;

/** The glyph of a link's state: none for "unknown" and for words the page does not know. */
export type StateGlyph = "branch" | "check" | "cross";

/** What a link's state shows: its word, as the record has it, and its glyph. "unknown", which a link that was just made has, says nothing. */
export function stateView(ref: Pick<PullRef, "prState">): {
  word: string;
  glyph: StateGlyph | null;
} {
  const word = ref.prState && ref.prState !== "unknown" ? ref.prState : "";
  const glyph =
    word === "open" ? "branch" : word === "merged" ? "check" : word === "closed" ? "cross" : null;
  return { word, glyph };
}

function glyphNode(doc: Document, glyph: StateGlyph): SVGSVGElement {
  return glyph === "branch" ? branchIcon(doc) : glyph === "check" ? checkIcon(doc) : crossIcon(doc);
}

/** Draw a link's state in its slot: the glyph is swapped in place only when it changed, the word is text. */
function drawState(doc: Document, slot: HTMLElement, ref: PullRef): void {
  const [icon, word] = Array.from(slot.children) as [HTMLElement, HTMLElement];
  const view = stateView(ref);
  const want = view.glyph ?? "";
  if ((icon.dataset.icon ?? "") !== want) {
    icon.dataset.icon = want;
    icon.replaceChildren(...(view.glyph ? [glyphNode(doc, view.glyph)] : []));
  }
  setText(word, view.word);
}

interface Row {
  key: string;
  kind: "link" | "wait";
  ref: PullRef;
  /** In the record now. */
  listed: boolean;
}

/** The rows: every pull request the record has had since the session was opened or refreshed, in the order first seen. */
function rowsOf(refs: PullRefs, s: ViewState): Row[] {
  const now = new Map<string, Row>();
  for (const ref of s.record?.links ?? []) {
    const key = `link:${keyOfRef(ref)}`;
    now.set(key, { key, kind: "link", ref, listed: true });
  }
  for (const ref of s.record?.waits ?? []) {
    const key = `wait:${keyOfRef(ref)}`;
    now.set(key, { key, kind: "wait", ref, listed: true });
  }
  if (refs.forget) {
    refs.forget = false;
    for (const key of [...refs.rows.keys()]) {
      if (!now.has(key)) {
        refs.rows.delete(key);
      }
    }
  }
  for (const [key, row] of now) {
    refs.rows.set(key, { kind: row.kind, ref: row.ref });
  }
  return [...refs.rows].map(
    ([key, r]) => now.get(key) ?? { key, kind: r.kind, ref: r.ref, listed: false },
  );
}

function drawRows(
  doc: Document,
  refs: PullRefs,
  s: ViewState,
  rows: Row[],
  on: { openLink(url: string): void },
): void {
  const canRemove = offered(s.actions).pullRequests && !isGone(s.actions);
  const out = pullOut(s.actions) !== null;
  refs.list.hidden = rows.length === 0;
  sync(
    refs.list,
    rows,
    (r) => r.key,
    () => {
      const li = el(doc, "li", "pull");
      // A row that leaves the record takes the focus from its button, where Enter does nothing.
      li.tabIndex = -1;
      const line = el(doc, "span", "pull-line");
      const state = el(doc, "span", "state");
      const stateIcon = el(doc, "span", "state-icon");
      stateIcon.setAttribute("aria-hidden", "true");
      state.append(stateIcon, doc.createTextNode(" "), el(doc, "span", "state-word"));
      line.append(el(doc, "span", "rel"), doc.createTextNode(" "), el(doc, "span", "ref"), state);
      const slot = el(doc, "span", "pull-slot");
      const act = el(doc, "button", "btn pull-act");
      act.type = "button";
      slot.append(act);
      // A row that has left the record keeps all of the above where it was, unseen, so that it
      // keeps its height, and says so over it.
      const gone = el(doc, "span", "pull-gone");
      gone.append(
        el(doc, "span", "gone-ref"),
        doc.createTextNode(" "),
        el(doc, "span", "gone-why"),
      );
      li.append(line, slot, gone);
      return li;
    },
    (li, row) => {
      const [line, slot, gone] = Array.from(li.children) as HTMLElement[] as [
        HTMLElement,
        HTMLElement,
        HTMLElement,
      ];
      const act = slot.children[0] as HTMLButtonElement;
      setClass(li, row.listed ? "pull" : "pull gone");
      setText(line.children[0] as HTMLElement, row.kind === "link" ? "Linked" : "Waiting for");
      drawName(doc, line.children[1] as HTMLElement, row.ref, on);
      const state = line.children[2] as HTMLElement;
      state.hidden = row.kind !== "link";
      if (row.listed && row.kind === "link") {
        drawState(doc, state, row.ref);
      }
      setText(gone.children[0] as HTMLElement, pullName(row.ref));
      setText(
        gone.children[1] as HTMLElement,
        row.kind === "link" ? "No longer linked." : "No longer waited for.",
      );
      gone.hidden = row.listed;

      const name = pullName(row.ref);
      const removal = row.kind === "link" ? "unlink" : "stop";
      // A row that the record lists has its button, unless the session takes no change of its pull
      // requests or the name is not one the rules can read.
      act.hidden = !canRemove || parsePr(name) === null;
      act.dataset.act = removal;
      act.dataset.pr = keyOfRef(row.ref);
      setText(act, row.kind === "link" ? "Unlink" : "Stop waiting");
      // After an accepted Unlink or Stop, the button waits for a record read that shows it (SV-47):
      // the row is still listed, and a second press would be a second call.
      const settling = isBusy(s.actions, removal, name);
      act.setAttribute(
        "aria-label",
        `${row.kind === "link" ? "Unlink" : "Stop waiting for"} ${name}${
          settling && !out ? ": done, waiting for the record to show it" : ""
        }`,
      );
      // While a click on pull requests is out, this one waits: the place at the end says why, and
      // a screen reader hears it with the button.
      act.setAttribute("aria-disabled", out || settling ? "true" : "false");
      waitsFor(act, out);
    },
  );
}

/** The pull request's name, as a link to its address when the record's repository and number make one. */
function drawName(
  doc: Document,
  slot: HTMLElement,
  ref: PullRef,
  on: { openLink(url: string): void },
): void {
  const name = pullName(ref);
  const url = pullUrl(ref);
  let a = slot.firstElementChild as HTMLAnchorElement | null;
  if (!url) {
    slot.textContent = name;
    return;
  }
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
}

/** The place at the end: the one click, or else the longer reason about what is typed. */
function drawPlace(doc: Document, refs: PullRefs, a: ActionsState, more: string): void {
  const click = pullShown(a);
  const words: ClickWords | null =
    click && isPullClick(click) ? prClickWords(click, canRetry(a, click) && !isGone(a)) : null;
  const text = words?.words ?? more;
  refs.place.hidden = text === "";
  // Which click the place speaks of.
  refs.place.dataset.click = words && click ? click.id : "";
  setText(refs.placeWords, text);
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
      // The place's words are the reason for its buttons.
      button.setAttribute("aria-describedby", PLACE_WORDS);
    },
  );
}

/** The ids of the place's words, its note and the server's words. */
const PLACE_WORDS = "pr-place-words pr-place-note pr-place-detail";

/**
 * A button that waits for the click that is out is described by the place's words, which say so
 * ("The other buttons here wait for the answer"); otherwise by what it has of its own.
 */
function waitsFor(button: HTMLElement, out: boolean, own?: string): void {
  const want = out ? (own ? `${PLACE_WORDS} ${own}` : PLACE_WORDS) : own;
  if (want === undefined) {
    if (button.hasAttribute("aria-describedby")) {
      button.removeAttribute("aria-describedby");
    }
  } else if (button.getAttribute("aria-describedby") !== want) {
    button.setAttribute("aria-describedby", want);
  }
}

/** The line under the field and which button does something now, for what is typed. */
export function renderPullForm(refs: PullRefs, s: ViewState): void {
  const doc = refs.root.ownerDocument;
  // Only the focus of this part is looked after, and it is known before the draw takes it away.
  const active = focusedIn(doc, refs.root);
  const facts = pullForm(s.actions, refs.field.value);
  setText(refs.hint, facts.hint);
  refs.field.setAttribute("aria-invalid", facts.invalid ? "true" : "false");
  refs.link.setAttribute("aria-disabled", facts.link.disabled ? "true" : "false");
  refs.wait.setAttribute("aria-disabled", facts.wait.disabled ? "true" : "false");
  const out = pullOut(s.actions) !== null;
  waitsFor(refs.link, out, "pr-link-means");
  waitsFor(refs.wait, out, "pr-wait-means");
  drawPlace(doc, refs, s.actions, facts.more);
  keepPartFocus(refs, active, doc);
}

/**
 * When the focused button of this part goes, the focus goes where Enter changes nothing: to the
 * row that it was on, or to the line that opens the part, or to the part itself.
 */
function keepPartFocus(refs: PullRefs, active: HTMLElement | null, doc: Document): void {
  keepFocus(doc, active, [active?.closest<HTMLElement>("li.pull"), refs.summary, refs.root]);
}

/** Draw the pull request part for the state. */
export function renderPulls(
  doc: Document,
  refs: PullRefs,
  announce: HTMLElement,
  s: ViewState,
  on: { openLink(url: string): void },
): void {
  const active = focusedIn(doc, refs.root);
  const o = offered(s.actions);
  const deleted = s.session?.status === "deleted";
  refs.panel.hidden = !o.pullRequestsAdd;

  const rows = deleted ? [] : rowsOf(refs, s);
  drawRows(doc, refs, s, rows, on);

  // One line for the whole list, only when GitHub does not wake this session now.
  const failed = s.session?.status === "failed";
  const wake =
    rows.length > 0 || s.actions.github === "failed"
      ? wakeLine({
          github: s.actions.github,
          session: s.session,
          notFound: s.notFound,
          hasLink: (s.record?.links.length ?? 0) > 0,
        })
      : null;
  const known = s.session !== null || s.notFound;
  setText(refs.wake, known && wake ? wake : "");
  refs.wake.hidden = !(known && wake);

  // A merge deletes the session only where GitHub wakes it and the session can run its turn.
  const closes =
    s.record?.closesOnMerge === true &&
    !isGone(s.actions) &&
    !deleted &&
    !failed &&
    s.actions.github === "on";
  setText(refs.closes, closes ? CLOSES_ON_MERGE : "");
  refs.closes.hidden = !closes;

  // A click that came from the field has ended well: the field is emptied, unless the person has
  // typed something else since.
  if (refs.sent !== null) {
    const click = s.actions.clicks.find((c) => c.id === refs.sent);
    if (!click) {
      refs.sent = null;
    } else if (click.stage === "accepted") {
      const typed = parsePr(refs.field.value);
      if (typed && prKey(typed) === click.prKey) {
        refs.field.value = "";
      }
      refs.sent = null;
    }
  }
  renderPullForm(refs, s);

  refs.root.hidden =
    refs.panel.hidden &&
    refs.list.hidden &&
    refs.closes.hidden &&
    refs.wake.hidden &&
    refs.place.hidden;

  keepPartFocus(refs, active, doc);
  sayPulls(refs, announce, s);
}

/** Say each state of a click on a pull request once to a screen reader. What is there when a session is first drawn is not said. */
function sayPulls(refs: PullRefs, announce: HTMLElement, s: ViewState): void {
  const seen = refs.said;
  const next = new Map<string, string>();
  let say: string | undefined;
  for (const c of s.actions.clicks) {
    if (!isPullClick(c) || c.prKey === null) {
      continue;
    }
    const words = prSaid(c, canRetry(s.actions, c) && !isGone(s.actions));
    if (words === "") {
      continue;
    }
    next.set(c.id, words);
    if (seen !== null && seen.get(c.id) !== words) {
      say = words;
    }
  }
  refs.said = next;
  if (say !== undefined) {
    // The same words again are cleared first, or a screen reader would take them for no change.
    if (announce.textContent === say) {
      announce.textContent = "";
    }
    announce.textContent = say;
  }
}
