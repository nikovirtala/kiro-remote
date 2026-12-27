/**
 * kiro_wait_for_events and kiro_get_transcript logic.
 *
 * Both read through the {@link ToolClient} interface only, so they work
 * identically over the in-process and HTTP transports.
 *
 * kiro_wait_for_events contract (enforced here, not by the caller):
 *   - waits at most {@link MAX_WAIT_SECONDS} seconds for the underlying read
 *     (the client's long-poll `wait`),
 *   - returns at most {@link MAX_EVENTS} events,
 *   - returns at most {@link MAX_TEXT_CHARS} characters of extracted text,
 *   - states how much was truncated (eventsTruncated / textTruncated + counts),
 *   - includes nextCursor, turnStatus, and the pending-permission count so a
 *     calling agent can poll cheaply.
 *
 * kiro_get_transcript returns the assistant's text per turn (the concatenation of that turn's
 * assistant message chunks), never raw events. It is final for a turn that has ended and whose
 * ending event was read; the answer says `held: true` when events behind a gap were still held back.
 */

import type { ClientEvent, ClientPermission } from "@nikovirtala/kiro-remote-api";
import {
  EVENT_GAP_WAIT_MS,
  EVENTS_MAX_WAIT_SECONDS,
  type Principal,
} from "@nikovirtala/kiro-remote-core";
import type { ToolClient } from "./client.ts";

/**
 * Hard cap on how long kiro_wait_for_events blocks. Equal to the REST API's
 * `wait` maximum (EVENTS_MAX_WAIT_SECONDS, 20s, under the API Lambda's 29s
 * timeout and the HTTP API's 30s integration timeout); a larger value makes
 * every HTTP-transport poll a 400.
 */
export const MAX_WAIT_SECONDS = EVENTS_MAX_WAIT_SECONDS;
/** Hard cap on events returned by kiro_wait_for_events. */
export const MAX_EVENTS = 30;
/** Hard cap on characters of extracted text returned by kiro_wait_for_events. */
export const MAX_TEXT_CHARS = 8000;
/**
 * Upper bound on getEvents pages {@link finalTranscript} will read. A long
 * session's log can exceed a single read page, so the transcript pages through
 * all events; this cap guards against a non-advancing cursor and keeps the read
 * bounded for pathologically large logs.
 */
export const MAX_TRANSCRIPT_PAGES = 1000;
/**
 * How long one {@link finalTranscript} may wait in all, over every read, for gaps in the event
 * numbers to close or run out. The transcript runs in the API function, whose timeout is 29 s
 * (`timeout: Duration.seconds(29)` in packages/cdk/src/construct.ts) behind an HTTP API that gives
 * up after 30 s. 10 s leaves 19 s for the reads of a long log and the rest of the call, and is
 * enough for a gap whose later event is already half as old as the 20 s a gap holds
 * (EVENT_GAP_WAIT_MS). Change it only with that timeout in view.
 */
export const TRANSCRIPT_WAIT_BUDGET_MS = 10_000;

/** What a task says while its turn has ended but the text behind a gap is not read yet. */
export const TRANSCRIPT_HELD_MESSAGE =
  "The turn has ended; some of its events are still being stored. Poll again in a few seconds.";

/**
 * What a completed task says when its turn's ending event was not found within
 * {@link TRANSCRIPT_ENDING_WAIT_MS} of the turn's end: the text is what was read.
 */
export const TRANSCRIPT_UNCONFIRMED_MESSAGE =
  "The turn has ended, but its last event was not found, so the text may be incomplete.";

/**
 * What a completed task adds to its text when its turn's ending event was not found. The text and
 * `structuredContent.text` are one string, so a reader that sees only one of them is told.
 */
export const TRANSCRIPT_INCOMPLETE_NOTE =
  "\n\n[This text may be incomplete: the turn's last event was not found.]";

/**
 * How long after a turn's record has ended a task waits for the turn's ending event before it
 * completes without it. The same 20 seconds as a gap in the event numbers
 * ({@link EVENT_GAP_WAIT_MS}): one rule for an event that is stored late. The ending event is
 * stored before the worker ends the record, so one that is still unread this long after the end
 * was not returned by the query (a gap, a page that stopped early) or is not there: it expired, or
 * the turn was settled without one (a live turn is settled as completed when Kiro answers the
 * prompt, and a catch-up settles it when Kiro's replay reaches `turn_end`, in both cases also when
 * no `turn_completion` came, so no `turn.completed` is written). A delete and the reconcile end a turn as failed, and a failed turn's task never
 * reaches this rule. Waiting longer would hold a task for ever for the second kind; completing
 * sooner would cut the text of the first.
 */
export const TRANSCRIPT_ENDING_WAIT_MS = EVENT_GAP_WAIT_MS;

/** The normalized event types that carry assistant-visible text content. */
const ASSISTANT_TEXT_TYPES = new Set(["message.chunk"]);

/** Pull the plain text out of a content block, if any. */
function contentText(payload: unknown): string {
  if (typeof payload !== "object" || payload === null) {
    return "";
  }
  const content = (payload as { content?: unknown }).content;
  const block = content ?? payload;
  if (typeof block === "object" && block !== null) {
    const text = (block as { text?: unknown }).text;
    if (typeof text === "string") {
      return text;
    }
  }
  return "";
}

/** The trigger carried by a `turn_started` session.info event (written for wake turns). */
function triggerOf(
  payload: unknown,
): { source: "user" | "github"; deliveryIds: string[] } | undefined {
  const inner = (payload as { payload?: { trigger?: unknown } } | null)?.payload;
  const t = inner?.trigger as { source?: unknown; deliveryIds?: unknown } | undefined;
  if (!t || (t.source !== "user" && t.source !== "github")) {
    return undefined;
  }
  const ids = Array.isArray(t.deliveryIds)
    ? t.deliveryIds.filter((d) => typeof d === "string")
    : [];
  return { source: t.source, deliveryIds: ids as string[] };
}

/** The shape kiro_wait_for_events returns. */
export interface WaitForEventsResult {
  events: ClientEvent[];
  /** Concatenated assistant text across the returned events, capped. */
  text: string;
  nextCursor: number;
  turnStatus: string | null;
  /** Present, and `true`, only while the session is being deleted. */
  deleting?: true;
  pendingPermissionCount: number;
  eventsTruncated: boolean;
  /** Count of events dropped because of the {@link MAX_EVENTS} cap. */
  droppedEvents: number;
  textTruncated: boolean;
  /** Count of text characters dropped because of the {@link MAX_TEXT_CHARS} cap. */
  droppedTextChars: number;
}

/**
 * Long-poll a session's events and apply the wait/limit/truncation contract.
 * The underlying `wait` is clamped to {@link MAX_WAIT_SECONDS}.
 */
export async function collectEvents(
  client: ToolClient,
  principal: Principal,
  args: { sessionId: string; after: number; types?: string[] },
): Promise<WaitForEventsResult> {
  const page = await client.getEvents(principal, args.sessionId, {
    after: args.after,
    wait: MAX_WAIT_SECONDS,
    ...(args.types ? { types: args.types } : {}),
  });

  const all = page.events;
  const totalReturned = all.length;
  const events = all.slice(0, MAX_EVENTS);
  const eventsTruncated = totalReturned > MAX_EVENTS;
  const droppedEvents = eventsTruncated ? totalReturned - MAX_EVENTS : 0;

  // nextCursor is the seq of the last event WE RETURN, so a follow-up poll that
  // was truncated continues from the cut and does not skip dropped events.
  const nextCursor = events.length > 0 ? events[events.length - 1].seq : page.nextCursor;

  // Extract assistant text from the returned (already event-capped) events.
  let text = "";
  for (const ev of events) {
    if (ASSISTANT_TEXT_TYPES.has(ev.type)) {
      text += contentText(ev.payload);
    }
  }
  const fullTextLength = text.length;
  const textTruncated = fullTextLength > MAX_TEXT_CHARS;
  const droppedTextChars = textTruncated ? fullTextLength - MAX_TEXT_CHARS : 0;
  if (textTruncated) {
    text = text.slice(0, MAX_TEXT_CHARS);
  }

  const { permissions } = await client.listPermissions(principal, args.sessionId, {
    status: "pending",
  });
  const pendingPermissionCount = permissions.filter(
    (p: ClientPermission) => p.status === "pending",
  ).length;

  return {
    events,
    text,
    nextCursor,
    turnStatus: page.turnStatus,
    ...(page.deleting ? { deleting: true as const } : {}),
    pendingPermissionCount,
    eventsTruncated,
    droppedEvents,
    textTruncated,
    droppedTextChars,
  };
}

/** One turn's final assistant text. */
export interface TranscriptTurn {
  turnId: string | null;
  text: string;
  /**
   * Why the turn started. A GitHub wake carries the webhook delivery ids; a
   * person-started turn is `{ source: "user", deliveryIds: [] }`.
   */
  trigger: { source: "user" | "github"; deliveryIds: string[] };
}

/** The shape kiro_get_transcript returns. */
export interface TranscriptResult {
  sessionId: string;
  turns: TranscriptTurn[];
  /**
   * Present (and true) when the text is not all of it: events behind a gap in the event numbers
   * were still held back when the wait budget ({@link TRANSCRIPT_WAIT_BUDGET_MS}) ran out. Read
   * again in a few seconds; the missing event is stored or given up within 20 s of the event
   * after it.
   */
  held?: true;
}

/**
 * Build the assistant's FINAL text per turn by reading the whole event log and
 * concatenating each turn's assistant message chunks in sequence order. Raw
 * events are never returned; only the resolved per-turn text.
 */
export async function finalTranscript(
  client: ToolClient,
  principal: Principal,
  sessionId: string,
): Promise<TranscriptResult> {
  return (await readTranscript(client, principal, sessionId)).transcript;
}

/** Whether an event ends its turn: `turn.completed`, or a `turn.failed` that is not a refused command. */
function endsTurn(ev: { type: string; rawType: string }): boolean {
  if (ev.type === "turn.completed") {
    return true;
  }
  // A refused cancel or a queue failure names a turn without ending the one that runs.
  return ev.type === "turn.failed" && ev.rawType !== "operation_rejected";
}

/**
 * {@link finalTranscript}, and the turns whose ending event it read. A task whose turn has ended
 * uses `ended` to tell a gap that can hide text of its turn from one that cannot: event numbers
 * are given in order, so once a turn's ending event is read, what the turn wrote before it is read
 * or given up, and a gap after it (the next turn's events, a `session.info`) hides nothing of it.
 * With `untilEnded` set, the transcript stops waiting for a gap as soon as it has read that turn's
 * ending event.
 *
 * This holds because the bridge writes a turn's events one at a time, in the order Kiro sends
 * them, and the coalescer flushes a turn's buffered text before any other event (so before
 * `turn.completed`); a turn's record is ended only after its last event is stored, so a completed
 * turn has no text still to be stored. A turn whose record ended without an ending event (the event
 * expired, or the turn was settled without a `turn_completion`: by its live run when Kiro answered
 * the prompt, or by a catch-up on `turn_end`) never reads as ended:
 * {@link transcriptReadiness} holds its task until {@link TRANSCRIPT_ENDING_WAIT_MS} has passed
 * since the record ended, and then completes it with a note that the text may be incomplete.
 */
export async function readTranscript(
  client: ToolClient,
  principal: Principal,
  sessionId: string,
  opts: { untilEnded?: string } = {},
): Promise<{
  transcript: TranscriptResult;
  ended: ReadonlySet<string | null>;
  /** The newest `ts` of any event read (epoch ms, the bridge's clock); null for an empty log. */
  newestEventAt: number | null;
}> {
  const ended = new Set<string | null>();
  let newestEventAt: number | null = null;
  const byTurn = new Map<string | null, string>();
  const triggers = new Map<string | null, { source: "user" | "github"; deliveryIds: string[] }>();
  const order: Array<string | null> = [];

  // Page through the WHOLE log from the start. A single getEvents read is
  // bounded (the API/DynamoDB read returns at most one page), so advance the
  // cursor by the last-returned seq and keep reading until a page is empty or
  // stops advancing. A hard cap on iterations guards against a non-advancing
  // cursor so this never loops forever.
  //
  // A page can stop before a gap in the event numbers (an event is stored after a later one) and
  // say `held`. The text after the gap is not read yet, so the next read waits for the gap to
  // close or run out instead of ending the transcript there. All waits together stay within
  // TRANSCRIPT_WAIT_BUDGET_MS, and each read gets only what is left of it, in whole seconds (the
  // REST `wait` is an integer, and the stdio client goes through REST). With no gap nothing waits.
  const deadline = Date.now() + TRANSCRIPT_WAIT_BUDGET_MS;
  let held = false;
  let after = 0;
  let wait = 0;
  for (let i = 0; i < MAX_TRANSCRIPT_PAGES; i++) {
    const page = await client.getEvents(principal, sessionId, { after, wait });
    held = page.held === true;
    let maxSeq = after;
    for (const ev of page.events) {
      // Only accumulate events strictly beyond the cursor so a client that
      // repeats a page (rather than returning an empty one) cannot double-count.
      if (ev.seq <= after) {
        continue;
      }
      maxSeq = Math.max(maxSeq, ev.seq);
      const at = Date.parse(ev.ts);
      if (Number.isFinite(at) && (newestEventAt === null || at > newestEventAt)) {
        newestEventAt = at;
      }
      if (endsTurn(ev)) {
        ended.add(ev.turnId);
      }
      if (ev.type === "session.info" && ev.rawType === "turn_started") {
        const trigger = triggerOf(ev.payload);
        if (trigger) {
          triggers.set(ev.turnId, trigger);
          if (!byTurn.has(ev.turnId)) {
            // A wake turn is listed even if the agent has said nothing yet.
            byTurn.set(ev.turnId, "");
            order.push(ev.turnId);
          }
        }
        continue;
      }
      if (!ASSISTANT_TEXT_TYPES.has(ev.type)) {
        continue;
      }
      const text = contentText(ev.payload);
      if (text === "") {
        continue;
      }
      const key = ev.turnId;
      if (!byTurn.has(key)) {
        byTurn.set(key, "");
        order.push(key);
      }
      byTurn.set(key, (byTurn.get(key) ?? "") + text);
    }
    // Advance by the highest NEW seq seen; stop when the cursor cannot advance
    // (an empty page, or a page with nothing beyond the cursor / no more rows).
    const next = Math.max(page.nextCursor, maxSeq);
    const left = Math.floor((deadline - Date.now()) / 1000);
    // Waiting is for a gap that can hide text of the turn asked about: not once its end is read.
    const needsWait = held && !(opts.untilEnded !== undefined && ended.has(opts.untilEnded));
    if (needsWait && left >= 1) {
      wait = Math.min(MAX_WAIT_SECONDS, left);
    } else {
      wait = 0;
      if (next <= after) {
        break;
      }
    }
    after = next;
  }

  const transcript: TranscriptResult = {
    sessionId,
    turns: order.map((turnId) => ({
      turnId,
      text: byTurn.get(turnId) ?? "",
      trigger: triggers.get(turnId) ?? { source: "user", deliveryIds: [] },
    })),
    ...(held ? { held: true as const } : {}),
  };
  return { transcript, ended, newestEventAt };
}

/**
 * Whether the text read for an ended turn may be given as the task's result.
 *
 *  - `ready`: the turn's ending event was read; what the turn wrote before it was read or given up.
 *  - `held`: it was not read and the turn's record ended less than {@link TRANSCRIPT_ENDING_WAIT_MS}
 *    ago. Not ready; the client polls again.
 *  - `unconfirmed`: it was not read and the wait is over. The task completes, and says the text may
 *    be incomplete.
 *
 * Both task stores use it, for `create` as well as `get`. The rule is a function of the ending event
 * and of time alone, and time only moves forward, so a task that was `ready` or `unconfirmed` is
 * never `held` by a later read, whatever opens in the log after it. A gap does not hold the task:
 * a gap that can hide this turn's text lies before the turn's ending event, and the event after it
 * is that ending event or an earlier one of the turn, all written before the record ended, so the
 * gap has run out ({@link EVENT_GAP_WAIT_MS} counts from that event's `ts`) 20 seconds after the
 * end. A turn ended later than its last events (by a delete or a catch-up) has older events still.
 * Where the ending event itself is missing, a later event can keep a gap open past that; the task
 * completes anyway and says the text may be incomplete.
 *
 * `now` is the store's clock and `endedAt` the bridge's. The newest event read is the bridge's
 * clock too, and a store clock behind it is lifted to it (`max`), which is still monotone: anything
 * written after the turn ends corrects a clock that is behind. With nothing written after it, a
 * clock behind by d holds the task for d plus 20 seconds, and a clock ahead ends the hold early,
 * which only turns a held task into one that says the text may be incomplete.
 */
export function transcriptReadiness(args: {
  ended: ReadonlySet<string | null>;
  turnId: string;
  /** When the turn's record ended (ISO-8601); null when it did not say. */
  turnEndedAt: string | null;
  /** The store's clock, epoch ms. */
  now: number;
  /** From {@link readTranscript}. */
  newestEventAt: number | null;
}): "ready" | "held" | "unconfirmed" {
  if (args.ended.has(args.turnId)) {
    return "ready";
  }
  const endedAt = args.turnEndedAt === null ? Number.NaN : Date.parse(args.turnEndedAt);
  if (!Number.isFinite(endedAt)) {
    return "unconfirmed";
  }
  const reference = Math.max(args.now, args.newestEventAt ?? Number.NEGATIVE_INFINITY);
  return reference - endedAt < TRANSCRIPT_ENDING_WAIT_MS ? "held" : "unconfirmed";
}
