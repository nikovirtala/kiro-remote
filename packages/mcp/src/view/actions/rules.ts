/**
 * The rules of an action (design section 5.5): what became of each click.
 *
 * `step(state, event)` takes the state and one event, a click, an answer, an error, a read or
 * time that has passed, and gives the next state with the calls to make. It is a plain function
 * over plain values: it keeps no state of its own, never changes its arguments, and takes the
 * clock, the click ids and the keys from the event. A call is made only for a click or a retry.
 *
 * The state is everything the card needs to draw, so the page asks nothing else.
 */

import { CALL_TIMEOUT_MS, classifyFailure, TIMED_OUT } from "./errors.ts";
import { parsePr, prKey, prKeyOf, prShort, safeRef } from "./pr.ts";
import { askedMatches } from "./text.ts";
import type {
  ActionEvent,
  ActionKind,
  ActionsState,
  ActivityFacts,
  Call,
  Click,
  ClickEvent,
  Ghost,
  Ignored,
  Lost,
  RecordFacts,
  StepResult,
  ToolName,
} from "./types.ts";
import { isValidKey, NOTE_ACTIONS } from "./words.ts";

/** How long a discarded follow-up may still show up as a turn that no other click may take. */
export const GHOST_MS = 60 * 60 * 1000;

/**
 * How long after a record read that contradicts an accepted click the read that is believed must
 * start: "a few seconds later" in the design, so that two reads close together (a Refresh pressed
 * twice, or another click's read) do not count as two. The card reads the record then (schedule.ts).
 */
export const DOUBT_MS = 3_000;

/** How much of a server's refusal is kept to show. */
const DETAIL_MAX = 300;

type Mutable<T> = T extends readonly (infer U)[]
  ? Mutable<U>[]
  : T extends object
    ? { -readonly [K in keyof T]: Mutable<T[K]> }
    : T;

type Draft = Mutable<ActionsState>;
type DraftClick = Mutable<Click>;

const TOOL: Readonly<Record<ActionKind, ToolName>> = {
  send: "kiro_send_prompt",
  delete: "kiro_delete_session",
  link: "kiro_link_pull_request",
  unlink: "kiro_unlink_pull_request",
  wait: "kiro_wait_for_pull_request",
  stop: "kiro_stop_waiting_for_pull_request",
};

/** The state of a card that has not read anything yet. Nothing is offered until a read says. */
export function createState(sessionId: string): ActionsState {
  return {
    sessionId,
    github: "unknown",
    session: null,
    record: null,
    seen: [],
    clicks: [],
    ghosts: [],
    claims: [],
    usedClickIds: [],
    usedKeys: [],
    deleteArmed: false,
    deleteLost: null,
    deleteSince: null,
    deleteFailed: false,
    deleteChanged: false,
    log: [],
  };
}

/* -------------------------------------------------------------------------- */
/* What is offered                                                            */
/* -------------------------------------------------------------------------- */

/** Whether the session is deleted, being deleted or not found: nothing is offered then (SV-48). */
export function isGone(state: ActionsState): boolean {
  const s = state.session;
  return s !== null && (s.deleting || s.status === "deleted" || s.status === "not-found");
}

/** The session is being deleted or deleted, as a read says, or as a delete that the server took says. */
export function isDeleting(state: ActionsState): boolean {
  return (
    state.session?.deleting === true ||
    state.clicks.some((c) => c.action === "delete" && c.stage === "accepted")
  );
}

/** A delete of this session was clicked and has not been refused. */
function deleteInProgress(state: ActionsState): boolean {
  return state.clicks.some((c) => c.action === "delete" && c.stage !== "refused");
}

/** The statuses in which a turn runs, or is about to: a delete ends its work. */
const TURN_RUNS = new Set(["provisioning", "running", "awaiting_permission"]);

/**
 * What a delete would end now, or null while the card does not know: it needs a read of the
 * activity (the turn and the queue) and one of the record (the waits).
 */
export function lostOf(state: ActionsState): Lost | null {
  if (state.session === null || state.record === null) {
    return null;
  }
  return {
    turn: TURN_RUNS.has(state.session.status),
    prompts: state.session.prompts,
    waits: state.record.waits.length,
  };
}

/**
 * What would be lost, from reads that were sent after the line was opened at `since`, or null
 * while there are none of both kinds. A box never speaks from facts older than itself.
 */
function freshLost(state: ActionsState, since: number | null): Lost | null {
  if (
    since !== null &&
    ((state.session?.at ?? Number.NEGATIVE_INFINITY) < since ||
      (state.record?.at ?? Number.NEGATIVE_INFINITY) < since)
  ) {
    return null;
  }
  return lostOf(state);
}

function sameLost(a: Lost | null, b: Lost | null): boolean {
  return (
    a !== null && b !== null && a.turn === b.turn && a.prompts === b.prompts && a.waits === b.waits
  );
}

export interface Offered {
  /** A text box and Send (SV-48, SV-51). */
  readonly followUp: boolean;
  /**
   * The line that opens the delete. Only where the server's activity says whether a session is
   * being deleted (SV-53), and where the card knows what a delete would end.
   */
  readonly delete: boolean;
  /**
   * The pull requests of the session: their list, a way to unlink and a way to stop waiting. Only
   * where the deployment has the GitHub feature (`kiro_capabilities`).
   */
  readonly pullRequests: boolean;
  /**
   * The field and the buttons that link and wait. A failed session is offered none: GitHub's wake
   * for a failed session is dropped (`drainInbox`, reason `session_failed`), so a link or a wait
   * made now would say that the session is woken, and it would not be. Unlinking and stopping a
   * wait stay, so that nothing is left tied to a session that cannot use it.
   */
  readonly pullRequestsAdd: boolean;
}

/** What the card may offer for the session. */
export function offered(state: ActionsState): Offered {
  if (state.session === null || isGone(state) || deleteInProgress(state)) {
    return { followUp: false, delete: false, pullRequests: false, pullRequestsAdd: false };
  }
  const failed = state.session.status === "failed";
  const github = state.github === "on";
  return {
    followUp: !failed,
    delete: state.session.deletes && lostOf(state) !== null,
    pullRequests: github,
    pullRequestsAdd: github && !failed,
  };
}

function slotOf(action: ActionKind, key: string | null): string {
  return key ? `${action}:${key}` : action;
}

/**
 * An accepted Unlink or Stop waiting whose effect no record read has decided yet. The record
 * still lists the pull request until one has, and its button must not make a second call.
 */
function awaitsRecord(c: Click): boolean {
  return (
    c.stage === "accepted" &&
    (c.action === "unlink" || c.action === "stop") &&
    !c.decided &&
    !c.notListed
  );
}

/**
 * Whether the button for this action (and pull request) does nothing now (SV-47): its click is
 * out or not confirmed, or, for Unlink and Stop waiting, accepted and not yet decided by the record.
 */
export function isBusy(state: ActionsState, action: ActionKind, pr?: string): boolean {
  const key = pr === undefined ? null : prKeyOf(pr);
  const slot = slotOf(action, key);
  return state.clicks.some(
    (c) =>
      c.slot === slot && (c.stage === "sending" || c.stage === "unconfirmed" || awaitsRecord(c)),
  );
}

/**
 * Whether an accepted click on a pull request has yet to be decided by a record read sent after it
 * was accepted: the card keeps reading the record for it, while it is doubted.
 */
export function awaitsDecision(c: Click): boolean {
  return c.stage === "accepted" && c.prKey !== null && !c.decided && !c.notListed;
}

/**
 * The click on pull requests that the others wait for: one that is out or not confirmed. Null
 * when there is none. One click on pull requests at a time.
 */
export function pullOut(state: ActionsState): Click | null {
  return (
    state.clicks.find(
      (c) =>
        c.prKey !== null &&
        pairOf(c.action) !== null &&
        (c.stage === "sending" || c.stage === "unconfirmed"),
    ) ?? null
  );
}

/**
 * The click on pull requests that the card shows, in its one place: the newest that still has
 * something to say. Null when there is none.
 */
export function pullShown(state: ActionsState): Click | null {
  for (const c of [...state.clicks].reverse()) {
    if (c.prKey !== null && pairOf(c.action) !== null) {
      return c.finished ? null : c;
    }
  }
  return null;
}

/* -------------------------------------------------------------------------- */
/* The step                                                                   */
/* -------------------------------------------------------------------------- */

function unchanged(state: ActionsState, ignored: Ignored): StepResult {
  return { state, calls: [], ignored };
}

/** Take the next state and the calls to make for one event. */
export function step(state: ActionsState, event: ActionEvent): StepResult {
  switch (event.type) {
    case "click":
      return onClick(state, event);
    case "github":
      return state.github === event.feature
        ? unchanged(state, "duplicate")
        : { state: { ...state, github: event.feature }, calls: [] };
    case "arm-delete": {
      if (!offered(state).delete || isBusy(state, "delete")) {
        return unchanged(state, "not-offered");
      }
      if (state.deleteArmed) {
        return unchanged(state, "duplicate");
      }
      // What the person is shown is what is held: a change of it disarms (see `settle`).
      const since = event.now ?? null;
      return {
        state: {
          ...state,
          deleteArmed: true,
          deleteSince: since,
          deleteLost: freshLost(state, since),
          deleteFailed: false,
          deleteChanged: false,
        },
        calls: [],
      };
    }
    case "disarm-delete":
      return state.deleteArmed || state.deleteChanged
        ? { state: closedDelete(state, false), calls: [] }
        : unchanged(state, "duplicate");
    case "read-failed": {
      const since = state.deleteSince;
      if (
        !state.deleteArmed ||
        state.deleteLost !== null ||
        state.deleteFailed ||
        (since !== null && event.startedAt < since)
      ) {
        return unchanged(state, "duplicate");
      }
      return { state: { ...state, deleteFailed: true }, calls: [] };
    }
    case "retry":
      return onRetry(state, event.clickId, event.now);
    case "discard":
      return onDiscard(state, event.clickId, event.now);
    case "dismiss":
      return onDismiss(state, event.clickId);
    case "answered":
    case "failed":
    case "read":
    case "tick": {
      const d = structuredClone(state) as Draft;
      const ignored = apply(d, event);
      if (ignored) {
        return unchanged(state, ignored);
      }
      settle(d);
      return { state: d, calls: [] };
    }
  }
}

/** The delete closed: by the person (`changed` false), or by the card because what would be lost changed. */
function closedDelete(state: ActionsState, changed: boolean): ActionsState {
  return {
    ...state,
    deleteArmed: false,
    deleteLost: null,
    deleteSince: null,
    deleteFailed: false,
    deleteChanged: changed,
  };
}

function callFor(c: Click, sessionId: string): Call {
  const base = { sessionId, idempotencyKey: c.key };
  switch (c.action) {
    case "send":
      return {
        clickId: c.id,
        tool: TOOL.send,
        arguments: { ...base, prompt: c.text as string, whenBusy: "queue" },
      };
    case "delete":
      return { clickId: c.id, tool: TOOL.delete, arguments: base };
    default:
      return { clickId: c.id, tool: TOOL[c.action], arguments: { ...base, pr: c.pr as string } };
  }
}

function onClick(state: ActionsState, e: ClickEvent): StepResult {
  // One click, one key, and nothing else has it (SV-36).
  if (state.usedClickIds.includes(e.clickId) || state.usedKeys.includes(e.key)) {
    return unchanged(state, "duplicate");
  }
  if (!isValidKey(e.key) || typeof e.clickId !== "string" || e.clickId === "") {
    return unchanged(state, "bad-key");
  }

  let prText: string | null = null;
  let key: string | null = null;
  if (e.action !== "send" && e.action !== "delete") {
    const ref = typeof e.pr === "string" ? parsePr(e.pr) : null;
    if (!ref) {
      return unchanged(state, "bad-pr");
    }
    prText = prShort(ref);
    key = prKey(ref);
  }

  // The same button does nothing until its click is accepted, refused or not confirmed (SV-47).
  if (isBusy(state, e.action, prText ?? undefined)) {
    return unchanged(state, "busy");
  }
  // One click on pull requests at a time: while one is out or not confirmed, the others wait. A
  // follow-up and a delete do not wait for it.
  if (key !== null && pullOut(state) !== null) {
    return unchanged(state, "busy");
  }

  const o = offered(state);
  const allowed =
    e.action === "send"
      ? o.followUp
      : e.action === "delete"
        ? o.delete
        : e.action === "link" || e.action === "wait"
          ? o.pullRequestsAdd
          : o.pullRequests;
  if (!allowed) {
    return unchanged(state, "not-offered");
  }
  if (e.action === "send" && (typeof e.text !== "string" || e.text.trim() === "")) {
    return unchanged(state, "empty-text");
  }
  // Delete now goes only while the box is open and says what is lost, from reads sent after it opened.
  if (e.action === "delete" && (!state.deleteArmed || state.deleteLost === null)) {
    return unchanged(state, "not-armed");
  }
  if (key !== null) {
    const known = state.record;
    const inLinks = known?.links.includes(key) ?? false;
    const inWaits = known?.waits.includes(key) ?? false;
    const present = {
      link: inLinks,
      unlink: inLinks,
      wait: inWaits,
      stop: inWaits,
    }[e.action as "link" | "unlink" | "wait" | "stop"];
    if (e.action === "unlink" || e.action === "stop") {
      // Only what the record has can be removed, and the note takes its name from the record.
      if (known === null || !present) {
        return unchanged(state, "not-offered");
      }
    } else if (present) {
      return unchanged(state, "not-offered");
    }
  }

  const d = structuredClone(state) as Draft;
  // The card has one place for a click on pull requests: a new one ends what the older said.
  if (key !== null) {
    for (const old of d.clicks) {
      if (old.prKey !== null && pairOf(old.action) !== null) {
        old.finished = true;
      }
    }
  }
  const click: DraftClick = {
    id: e.clickId,
    key: e.key,
    action: e.action,
    slot: slotOf(e.action, key),
    text: e.action === "send" ? e.text : null,
    pr: prText,
    prKey: key,
    ref: key !== null && (e.action === "unlink" || e.action === "stop") ? key : null,
    clickedAt: e.now,
    acceptedAt: null,
    finished: false,
    decided: false,
    doubtedAt: null,
    notListed: false,
    attemptAt: e.now,
    attempts: 1,
    stage: "sending",
    beforeGuess: null,
    by: null,
    turnId: null,
    turnBy: null,
    followUp: null,
    reason: null,
    detail: null,
  };
  d.clicks.push(click);
  d.usedClickIds.push(e.clickId);
  d.usedKeys.push(e.key);
  if (e.action === "delete") {
    // The card has one place for a delete: a refusal that the person has since tried again is over.
    d.clicks = d.clicks.filter((old) => !(old.action === "delete" && old.stage === "refused"));
    d.deleteArmed = false;
    d.deleteLost = null;
    d.deleteSince = null;
    d.deleteFailed = false;
    d.deleteChanged = false;
  }
  settle(d);
  return { state: d, calls: [callFor(click, d.sessionId)] };
}

function onRetry(state: ActionsState, clickId: string, now: number): StepResult {
  const c = state.clicks.find((x) => x.id === clickId);
  if (!c) {
    return unchanged(state, "unknown-click");
  }
  // "Try again" repeats the same call with the same key, and only for a call not confirmed. Not
  // for a session that is gone: nothing is offered for it.
  if (c.stage !== "unconfirmed" || isGone(state)) {
    return unchanged(state, "not-retryable");
  }
  // A link or a wait is not tried again where neither is offered (a failed session), nor an
  // unlink or a stop where pull requests are not (SV-48).
  const o = offered(state);
  if (
    ((c.action === "link" || c.action === "wait") && !o.pullRequestsAdd) ||
    ((c.action === "unlink" || c.action === "stop") && !o.pullRequests)
  ) {
    return unchanged(state, "not-retryable");
  }
  const d = structuredClone(state) as Draft;
  const mine = d.clicks.find((x) => x.id === clickId) as DraftClick;
  mine.stage = "sending";
  mine.attemptAt = now;
  mine.attempts += 1;
  mine.reason = null;
  return { state: d, calls: [callFor(mine, d.sessionId)] };
}

/**
 * "Discard" forgets a click that was refused or is not confirmed.
 *
 * A follow-up that is discarded while not confirmed may still have been taken by the server. Its
 * turn can then show up after the person has sent the same text again, and the new click would
 * take it as its own effect and say "accepted" for a prompt it may not have sent. So the
 * discarded click leaves a ghost: the oldest turn that looks like its effect is kept for the
 * ghost, ahead of every click that came after it. The new click is then confirmed by its own
 * answer, which names the turn, or by the next matching turn. It is never confirmed by the
 * discarded one's. The ghost goes when it takes a turn, when its call answers, or after
 * {@link GHOST_MS}. The cost is that a new click may stay "not confirmed" when the discarded one
 * was never carried out, which is the safe side.
 */
function onDiscard(state: ActionsState, clickId: string, now: number): StepResult {
  const c = state.clicks.find((x) => x.id === clickId);
  if (!c) {
    return unchanged(state, "unknown-click");
  }
  if (c.stage !== "unconfirmed" && c.stage !== "refused") {
    return unchanged(state, "not-discardable");
  }
  const d = structuredClone(state) as Draft;
  d.clicks = d.clicks.filter((x) => x.id !== clickId);
  if (c.stage === "unconfirmed" && c.action === "send" && c.text !== null) {
    d.ghosts.push({ id: c.id, text: c.text, clickedAt: c.clickedAt, discardedAt: now });
  }
  settle(d);
  return { state: d, calls: [] };
}

function onDismiss(state: ActionsState, clickId: string): StepResult {
  const c = state.clicks.find((x) => x.id === clickId);
  if (!c) {
    return unchanged(state, "unknown-click");
  }
  const done =
    c.stage === "refused" ||
    (c.stage === "accepted" && c.action !== "delete" && c.followUp !== "waiting");
  if (!done) {
    return unchanged(state, "not-dismissable");
  }
  const d = structuredClone(state) as Draft;
  d.clicks = d.clicks.filter((x) => x.id !== clickId);
  return { state: d, calls: [] };
}

/* -------------------------------------------------------------------------- */
/* Events that change the state without a call                                */
/* -------------------------------------------------------------------------- */

type PlainEvent = Extract<ActionEvent, { type: "answered" | "failed" | "read" | "tick" }>;

function apply(d: Draft, e: PlainEvent): Ignored | null {
  switch (e.type) {
    case "answered":
      return onAnswered(d, e.clickId, e.turnId ?? null, e.pr ?? null, e.now ?? null);
    case "failed":
      return onFailed(d, e);
    case "read":
      onRead(d, e);
      return null;
    case "tick":
      onTick(d, e.now);
      return null;
  }
}

function claimOf(d: Draft, turnId: string) {
  return d.claims.find((x) => x.turnId === turnId);
}

function addLog(d: Draft, c: DraftClick): void {
  d.log.push({
    clickId: c.id,
    sessionId: d.sessionId,
    action: c.action,
    turnId: c.turnId,
    ref: c.ref,
  });
  if (d.log.length > NOTE_ACTIONS) {
    d.log.splice(0, d.log.length - NOTE_ACTIONS);
  }
}

function accept(d: Draft, c: DraftClick, by: "answer" | "read", at: number | null): void {
  if (c.stage === "accepted") {
    return;
  }
  c.stage = "accepted";
  c.by = by;
  c.acceptedAt = at;
  c.reason = null;
  c.detail = null;
  if (c.action === "send" && c.followUp === null) {
    c.followUp = "waiting";
  }
  addLog(d, c);
}

/** A click that was accepted on a guess goes back to what it was before. */
function unaccept(d: Draft, c: DraftClick): void {
  c.stage = c.beforeGuess ?? "sending";
  c.beforeGuess = null;
  c.by = null;
  c.acceptedAt = null;
  c.doubtedAt = null;
  c.followUp = null;
  d.log = d.log.filter((x) => x.clickId !== c.id);
}

function releaseClaim(d: Draft, turnId: string): void {
  d.claims = d.claims.filter((x) => x.turnId !== turnId);
}

/** The call named a turn. It corrects a guess that another click made, and this click's own. */
function takeByAnswer(d: Draft, c: DraftClick, turnId: string): void {
  const existing = claimOf(d, turnId);
  if (existing && existing.by !== c.id) {
    if (existing.source === "answer") {
      // Two answers for one turn cannot be told apart from a mistake: keep the first.
      return;
    }
    const other = d.clicks.find((x) => x.id === existing.by);
    if (other) {
      other.turnId = null;
      other.turnBy = null;
      if (other.beforeGuess !== null) {
        unaccept(d, other);
      } else {
        other.followUp = other.followUp === "started" ? "waiting" : other.followUp;
      }
    }
    d.ghosts = d.ghosts.filter((x) => x.id !== existing.by);
    releaseClaim(d, turnId);
  }
  if (c.turnId !== null && c.turnId !== turnId) {
    releaseClaim(d, c.turnId);
  }
  c.turnId = turnId;
  c.turnBy = "answer";
  releaseClaim(d, turnId);
  d.claims.push({ turnId, by: c.id, source: "answer" });
}

function onAnswered(
  d: Draft,
  clickId: string,
  turnId: string | null,
  pr: string | null,
  now: number | null,
): Ignored | null {
  const c = d.clicks.find((x) => x.id === clickId);
  if (!c) {
    const ghost = d.ghosts.find((x) => x.id === clickId);
    if (!ghost) {
      return "unknown-click";
    }
    // The discarded call answered after all. Its turn is its, and no click may take it.
    d.ghosts = d.ghosts.filter((x) => x.id !== clickId);
    if (turnId !== null && turnId !== "" && !claimOf(d, turnId)) {
      d.claims.push({ turnId, by: clickId, source: "answer" });
    }
    return null;
  }
  // An answer is the server saying it carried the call out, whatever came before it.
  if (c.stage !== "accepted") {
    c.beforeGuess = null;
    accept(d, c, "answer", now);
  } else if (c.beforeGuess !== null) {
    c.beforeGuess = null;
  }
  if (c.action === "send" && turnId !== null && turnId !== "") {
    takeByAnswer(d, c, turnId);
  }
  if ((c.action === "link" || c.action === "wait") && c.ref === null && c.prKey !== null) {
    const ref = safeRef(pr);
    if (ref === c.prKey) {
      c.ref = ref;
    }
  }
  return null;
}

function onFailed(d: Draft, e: Extract<ActionEvent, { type: "failed" }>): Ignored | null {
  const c = d.clicks.find((x) => x.id === e.clickId);
  if (!c) {
    return "unknown-click";
  }
  if (e.attempt !== undefined && e.attempt !== c.attempts) {
    return "stale";
  }
  // A later error never undoes an accepted action (SV-57), and a refusal stands.
  if (c.stage === "accepted" || c.stage === "refused") {
    return "settled";
  }
  const verdict = classifyFailure(e.failure);
  // A refusal of a retry says nothing of the first attempt, which the server may have carried out:
  // the click is not confirmed, with the reason, and not "not sent".
  c.stage = verdict.kind === "refused" && c.attempts > 1 ? "unconfirmed" : verdict.kind;
  c.reason = verdict.code;
  const text =
    e.failure.kind === "tool-error"
      ? e.failure.text
      : e.failure.kind === "protocol-error"
        ? e.failure.message
        : null;
  // The server's words are kept where the card has none of its own: for a refusal, and for an
  // error that no rule knows, which is not confirmed but is still an answer of the server's.
  c.detail =
    (verdict.kind === "refused" || verdict.code === "unknown-error") && text !== null
      ? text.slice(0, DETAIL_MAX)
      : null;
  return null;
}

function onTick(d: Draft, now: number): void {
  for (const c of d.clicks) {
    if (c.stage === "sending" && now - c.attemptAt >= CALL_TIMEOUT_MS) {
      c.stage = TIMED_OUT.kind;
      c.reason = TIMED_OUT.code;
    }
  }
  d.ghosts = d.ghosts.filter((g) => now - g.discardedAt < GHOST_MS);
}

/* -------------------------------------------------------------------------- */
/* Reads                                                                      */
/* -------------------------------------------------------------------------- */

function keysOf(list: RecordFacts["links"]): string[] {
  const out: string[] = [];
  for (const item of list ?? []) {
    const key = typeof item?.pr === "string" ? prKeyOf(item.pr) : null;
    if (key !== null && !out.includes(key)) {
      out.push(key);
    }
  }
  return out;
}

function onRead(d: Draft, e: Extract<ActionEvent, { type: "read" }>): void {
  const at = e.startedAt;
  const newer = d.session === null || d.session.at <= at;

  if (e.notFound === true && newer) {
    d.session = {
      status: "not-found",
      deleting: false,
      deletes: d.session?.deletes ?? true,
      prompts: 0,
      at,
    };
  }
  if (e.activity) {
    noteSeen(d, e.activity, at);
    if (newer) {
      d.session = {
        status: e.activity.session.status,
        deleting: e.activity.session.deleting,
        deletes: e.deletes !== false,
        prompts: promptsOf(e.activity),
        at,
      };
    }
  }
  // A list that the record does not carry says nothing: it is not an empty one.
  const links = e.record && Array.isArray(e.record.links) ? keysOf(e.record.links) : null;
  const waits = e.record && Array.isArray(e.record.waits) ? keysOf(e.record.waits) : null;
  if (links && waits && (d.record === null || d.record.at <= at)) {
    d.record = { links, waits, at };
  }

  for (const c of d.clicks) {
    if (at < c.clickedAt) {
      // A read that was sent before the click cannot show its effect.
      continue;
    }
    if (c.stage !== "sending" && c.stage !== "unconfirmed") {
      continue;
    }
    if (c.action === "delete") {
      // The effect of a delete: the session is being deleted or deleted, or it is not there to be
      // read any more (someone else's delete, or a merge's, got there first: the same end).
      const done = e.activity
        ? e.activity.session.deleting || e.activity.session.status === "deleted"
        : e.notFound === true;
      if (done) {
        accept(d, c, "read", at);
      }
    } else if (c.prKey !== null) {
      const key = c.prKey;
      const list = c.action === "link" || c.action === "unlink" ? links : waits;
      const there = list?.includes(key);
      const effect =
        list === null || list === undefined
          ? false
          : c.action === "link" || c.action === "wait"
            ? there
            : !there;
      if (effect) {
        if (c.action === "link" || c.action === "wait") {
          c.ref = key;
        }
        accept(d, c, "read", at);
      }
    }
  }

  if (e.activity) {
    claimTurns(d, e.activity, at);
    followUps(d, e.activity);
  }
  // What a record read says about a click on a pull request. A refused click is finished when a
  // read sent after it shows what it asked for: its refusal would no longer be true. An accepted
  // click is decided by a read sent after it was accepted: one that shows its effect finishes it;
  // one that shows the opposite is believed only when a read sent at least DOUBT_MS later says
  // the same, since a read may not see a write yet. The record then decides, and the click says nothing more, except a
  // wait, whose pull request had likely merged or closed already.
  for (const c of d.clicks) {
    if (c.prKey === null || (links === null && waits === null)) {
      continue;
    }
    // A newer click ends what an accepted one says (`finished`), but not that a read has yet to
    // decide it: the row's button waits for that.
    if (c.stage === "accepted" ? c.decided || c.notListed : c.finished) {
      continue;
    }
    const pair = pairOf(c.action);
    const list = pair === "link" ? links : pair === "wait" ? waits : null;
    if (list === null) {
      continue;
    }
    const there = list.includes(c.prKey);
    const effect = c.action === "link" || c.action === "wait" ? there : !there;
    if (c.stage === "refused") {
      if (at >= c.clickedAt && effect) {
        c.finished = true;
      }
      continue;
    }
    if (c.stage !== "accepted" || at < (c.acceptedAt ?? c.clickedAt)) {
      continue;
    }
    if (effect) {
      c.finished = true;
      c.decided = true;
    } else if (c.doubtedAt === null) {
      c.doubtedAt = at;
    } else if (at >= c.doubtedAt + DOUBT_MS) {
      c.decided = true;
      if (c.action === "wait") {
        c.notListed = true;
      } else {
        c.finished = true;
      }
    }
  }
  // The note names a pull request as the server's record spells it.
  for (const c of d.clicks) {
    if (c.stage === "accepted" && c.ref === null && c.prKey !== null) {
      if (c.action === "link" && links?.includes(c.prKey)) {
        c.ref = c.prKey;
      }
      if (c.action === "wait" && waits?.includes(c.prKey)) {
        c.ref = c.prKey;
      }
    }
  }
}

/**
 * The prompts that wait in the queue: the ones listed as queued, and the ones that are not listed.
 * A prompt that is `delivered` while no turn runs waits too: its turn has not started, and a delete
 * fails it. While a turn runs it is not counted, since it can be that turn's own prompt, and a
 * delivered prompt whose turn the read lists has started.
 */
function promptsOf(a: ActivityFacts): number {
  const runs = TURN_RUNS.has(a.session.status);
  const turns = new Set(a.turns.map((t) => t.id));
  const listed = a.queue.items.filter(
    (q) =>
      q.status === "queued" ||
      (q.status === "delivered" && !runs && !(typeof q.turnId === "string" && turns.has(q.turnId))),
  ).length;
  const omitted = a.queue.omitted;
  return listed + (typeof omitted === "number" && omitted > 0 ? omitted : 0);
}

function noteSeen(d: Draft, a: ActivityFacts, at: number): void {
  const index = new Map(d.seen.map((s, i) => [s.id, i] as const));
  const see = (id: unknown) => {
    if (typeof id !== "string") {
      return;
    }
    const i = index.get(id);
    if (i === undefined) {
      index.set(id, d.seen.length);
      d.seen.push({ id, at });
    } else if ((d.seen[i] as { at: number }).at > at) {
      (d.seen[i] as { at: number }).at = at;
    }
  };
  for (const t of a.turns) {
    see(t.id);
  }
  for (const q of a.queue.items) {
    see(q.turnId);
  }
}

interface Candidate {
  readonly id: string;
  readonly when: string | null;
  readonly asked: string;
}

/** The turns and queued prompts that a person started, oldest first. */
function candidatesOf(a: ActivityFacts): Candidate[] {
  const byId = new Map<string, Candidate>();
  const add = (id: string, when: string | null, asked: string) => {
    const old = byId.get(id);
    if (!old) {
      byId.set(id, { id, when, asked });
    } else if (when !== null && (old.when === null || when < old.when)) {
      byId.set(id, { id, when, asked: old.asked });
    }
  };
  for (const t of a.turns) {
    if (t.startedBy === "person") {
      add(t.id, t.startedAt, t.asked);
    }
  }
  for (const q of a.queue.items) {
    add(q.turnId, q.queuedAt, q.asked);
  }
  return [...byId.values()].sort((x, y) => {
    if (x.when !== y.when) {
      if (x.when === null) {
        return 1;
      }
      if (y.when === null) {
        return -1;
      }
      return x.when < y.when ? -1 : 1;
    }
    return x.id < y.id ? -1 : x.id > y.id ? 1 : 0;
  });
}

/**
 * The effect of a follow-up (SV-55, SV-56): a turn or queued prompt that a person started, whose
 * id was in no read sent before the click, whose text starts the same, and that nothing else has
 * claimed. The oldest such one. The click that came first picks first, and a ghost (see
 * {@link onDiscard}) picks before a click made at the same time.
 */
function claimTurns(d: Draft, a: ActivityFacts, readAt: number): void {
  const first = new Map(d.seen.map((s) => [s.id, s.at] as const));
  const cands = candidatesOf(a);
  type Claimant =
    | { kind: "click"; click: DraftClick; text: string; at: number }
    | { kind: "ghost"; ghost: Mutable<Ghost>; text: string; at: number };
  const claimants: Claimant[] = [];
  for (const g of d.ghosts) {
    claimants.push({ kind: "ghost", ghost: g, text: g.text, at: g.clickedAt });
  }
  for (const c of d.clicks) {
    const waiting = c.stage === "sending" || c.stage === "unconfirmed";
    const unnamed = c.stage === "accepted" && c.turnId === null && c.followUp !== "failed";
    if (c.action === "send" && c.text !== null && (waiting || unnamed)) {
      claimants.push({ kind: "click", click: c, text: c.text, at: c.clickedAt });
    }
  }
  claimants.sort((x, y) => x.at - y.at);

  for (const who of claimants) {
    const hit = cands.find(
      (cand) =>
        !claimOf(d, cand.id) &&
        (first.get(cand.id) ?? Number.NEGATIVE_INFINITY) >= who.at &&
        askedMatches(who.text, cand.asked),
    );
    if (!hit) {
      continue;
    }
    if (who.kind === "ghost") {
      d.ghosts = d.ghosts.filter((g) => g.id !== who.ghost.id);
      d.claims.push({ turnId: hit.id, by: who.ghost.id, source: "guess" });
      continue;
    }
    const c = who.click;
    if (c.stage !== "accepted") {
      c.beforeGuess = c.stage as "sending" | "unconfirmed";
    }
    c.turnId = hit.id;
    c.turnBy = "guess";
    d.claims.push({ turnId: hit.id, by: c.id, source: "guess" });
    accept(d, c, "read", readAt);
  }
}

const FAILED_BEFORE_START = new Set(["failed", "refused", "cancelled"]);

/** Where each accepted follow-up stands: waiting, started (its text is dropped) or failed. */
function followUps(d: Draft, a: ActivityFacts): void {
  const turns = new Map(a.turns.map((t) => [t.id, t] as const));
  const queue = new Map(a.queue.items.map((q) => [q.turnId, q] as const));
  for (const c of d.clicks) {
    // Its text is kept until its turn starts. Only a turn that the call named is known to be its
    // own, so a guess keeps the text, in case the answer corrects it.
    if (c.followUp === "started" && c.turnBy === "answer") {
      c.text = null;
    }
    if (c.action !== "send" || c.stage !== "accepted" || c.followUp !== "waiting") {
      continue;
    }
    if (c.turnId !== null) {
      const turn = turns.get(c.turnId);
      const queued = queue.get(c.turnId);
      if (turn) {
        if (turn.status === "queued") {
          // still waiting
        } else if (turn.startedAt === null && FAILED_BEFORE_START.has(turn.status)) {
          c.followUp = "failed";
          c.reason = turn.reason ?? turn.status;
        } else {
          c.followUp = "started";
          if (c.turnBy === "answer") {
            c.text = null;
          }
        }
      } else if (queued) {
        if (queued.status === "failed") {
          c.followUp = "failed";
          c.reason = queued.reason ?? "failed";
        }
      }
    }
    if (c.followUp === "waiting" && a.session.status === "deleted") {
      c.followUp = "failed";
      c.reason = "session_deleted";
    }
  }
}

/* -------------------------------------------------------------------------- */
/* After every event                                                          */
/* -------------------------------------------------------------------------- */

/** The pair a pull request action belongs to: a link is undone by an unlink, a wait by a stop. */
function pairOf(action: ActionKind): "link" | "wait" | null {
  return action === "link" || action === "unlink"
    ? "link"
    : action === "wait" || action === "stop"
      ? "wait"
      : null;
}

/** What follows from the rest of the state, whichever event changed it. */
function settle(d: Draft): void {
  for (const entry of d.log) {
    const c = d.clicks.find((x) => x.id === entry.clickId);
    if (c) {
      entry.turnId = c.turnId;
      entry.ref = c.ref;
    }
  }
  if (d.deleteArmed) {
    if (isGone(d) || deleteInProgress(d) || !offered(d).delete) {
      Object.assign(d, closedDelete(d, false));
    } else if (d.deleteLost === null) {
      // The box is reading: it speaks once a read of each kind, sent after it opened, has answered.
      const lost = freshLost(d, d.deleteSince);
      if (lost !== null) {
        d.deleteLost = { ...lost };
        d.deleteFailed = false;
      }
    } else if (!sameLost(d.deleteLost, lostOf(d))) {
      // What would be lost is not what the person was shown: close it, and say so.
      Object.assign(d, closedDelete(d, true));
    }
  }
  if (isGone(d) || deleteInProgress(d)) {
    d.deleteChanged = false;
  }
}
