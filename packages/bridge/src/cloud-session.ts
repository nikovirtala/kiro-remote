/**
 * Cloud-session state and rejection primitives used by the Lambda consumer
 * ({@link LambdaConsumer} in lambda-consumer.ts).
 *
 * WHAT LIVES HERE
 * Everything the consumer needs that does NOT depend on the engine process:
 *  - the per-session runtime ({@link SessionRuntime}, {@link createRuntime})
 *    and the durable-row -> machine mapping ({@link stateOf});
 *  - event writes through the repository (writeEvent), with the EventsWritten
 *    and TimeToFirstEvent metrics;
 *  - the state-machine + durable-row transitions a turn causes
 *    (applyMachine, persistSessionStatus, beginResume);
 *  - per-session idempotency bookkeeping (the `launched` flag, the
 *    `launchAlreadyIssued` durable-row check for the runtime-reset case, and the
 *    `issuedTurns` set with FIFO eviction at {@link MAX_ISSUED_TURNS});
 *  - the decisions that reject an operation that cannot be honored for a cloud
 *    session ({@link UnsupportedCloudOperationError} for a mid-turn steer and a
 *    cancel) and the client-visible rejection persist
 *    (recordUnsupportedRejection). A `whenBusy=queue` prompt is not rejected: it
 *    waits on the session's queue (service/queue.ts) and runs when the turn in
 *    front of it has ended.
 *
 * The engine itself (initialize, session/new, session/load, session/prompt,
 * session/delete) is driven by the consumer through {@link KasEngine}; keeping
 * this module engine-free lets its rules be tested without a child process.
 *
 * A cloud turn is effectively NON-INTERACTIVE: it runs in Kiro's cloud sandbox
 * and the short-lived engine only relays its updates, so nothing can interleave
 * with a turn once it starts. That is why mid-turn steer and cancel are
 * rejected rather than forwarded, and why a prompt for a busy session waits on
 * the queue instead of being handed to the agent.
 */

import {
  Coalescer,
  type MachineState,
  type NormalizedEvent,
  type PromptMark,
  type Repository,
  type SessionInputs,
  type SessionMetaItem,
  type SessionWrite,
  sessionPk,
  type TurnSend,
  type TurnTrigger,
  transition,
  turnSk,
} from "@nikovirtala/kiro-remote-core";
import type { Logger } from "./logger.ts";
import type { Metrics } from "./metrics.ts";

/**
 * A PERMANENT "this operation cannot be honored for a cloud session" rejection.
 *
 * A cloud turn runs in Kiro's cloud sandbox and the short-lived engine only
 * relays it, so a mid-turn steer/cancel genuinely cannot be honored. This is NOT a transient
 * dispatch failure: redelivering the same command will reject identically every
 * time. The consumer recognizes this sentinel and treats it as
 * "log + persist a client-visible rejection + ack the message" rather than
 * leaving the message for SQS redelivery (which on the DLQ-less FIFO command
 * queue would head-of-line-block the session's entire command stream and loop
 * ~every visibility timeout until the turn happens to settle). Genuine transient
 * failures throw a plain Error and keep the redelivery semantics.
 */
export class UnsupportedCloudOperationError extends Error {
  /** The command kind that was rejected (for the client-visible event). */
  readonly operation: string;
  constructor(operation: string, message: string) {
    super(message);
    this.name = "UnsupportedCloudOperationError";
    this.operation = operation;
  }
}

/**
 * Cap on {@link SessionRuntime.issuedTurns}. The set exists only for follow-up
 * idempotency (dedupe a redelivered `prompt` command by turn id); a redelivery
 * is only possible within the SQS retention window, so retaining the most
 * recent ids is sufficient. Bounding the set keeps a long-lived session with
 * many turns from growing it without limit (it is otherwise freed only on
 * session delete). FIFO eviction of the oldest id is safe: an id old enough to
 * be evicted is far past any plausible redelivery.
 */
export const MAX_ISSUED_TURNS = 512;

/** Per-session runtime state held in the bridge (not the durable store). */
export interface SessionRuntime {
  id: string;
  machine: MachineState;
  coalescer: Coalescer;
  inputs: SessionInputs;
  kiroSessionId: string | null;
  /** The in-flight turn id, or null. */
  activeTurnId: string | null;
  /** Timing for metrics. */
  turnStartedAt: number | null;
  firstEventAt: number | null;
  launchStartedAt: number;
  /**
   * True once this runtime has issued its launch (session/new) so a
   * redelivered launch command is a logged no-op rather than a second cloud
   * session / second first-turn (SQS at-least-once + visibility-timeout
   * redelivery). Set as soon as the launch begins.
   */
  launched: boolean;
  /**
   * Follow-up turn ids this runtime has already accepted, so a redelivered
   * `prompt` command (SQS at-least-once) does NOT start a second turn and, if it
   * lands mid-turn, is NOT reinterpreted as a steer. A turn id is recorded the
   * moment the prompt is accepted (idempotency, not a queue).
   */
  issuedTurns: Set<string>;
}

/** Dependencies for the cloud-session primitives (no engine process). */
export interface CloudSessionDeps {
  repo: Repository;
  logger: Logger;
  metrics: Metrics;
  now: () => number;
}

/** Build a fresh per-session runtime in the initial `provisioning` state. */
export function createRuntime(
  id: string,
  inputs: SessionInputs,
  now: () => number,
): SessionRuntime {
  return {
    id,
    machine: { session: "provisioning", turn: null },
    coalescer: new Coalescer(),
    inputs,
    kiroSessionId: null,
    activeTurnId: null,
    turnStartedAt: null,
    firstEventAt: null,
    launchStartedAt: now(),
    launched: false,
    issuedTurns: new Set(),
  };
}

/**
 * The cloud-session primitives. It operates on a {@link SessionRuntime} passed
 * in by the caller (the caller owns the runtime map and the engine).
 */
export class CloudSession {
  private readonly repo: Repository;
  private readonly logger: Logger;
  private readonly metrics: Metrics;
  private readonly now: () => number;

  constructor(deps: CloudSessionDeps) {
    this.repo = deps.repo;
    this.logger = deps.logger;
    this.metrics = deps.metrics;
    this.now = deps.now;
  }

  /* ------------------------------ event writes ----------------------------- */

  /**
   * Persist a single normalized event through the repository and bump the
   * EventsWritten metric, recording TimeToFirstEvent the first time an event
   * lands for the runtime. GET /v1/sessions/{id}/events reads what this writes.
   */
  async writeEvent(rt: SessionRuntime, ev: NormalizedEvent, now: number): Promise<void> {
    await this.repo.appendEvent(rt.id, {
      turnId: ev.turnId ?? rt.activeTurnId,
      ts: new Date(now).toISOString(),
      type: ev.type,
      rawType: ev.rawType,
      replay: ev.replay,
      payload: ev as unknown,
    });
    this.metrics.count("EventsWritten");
    if (rt.firstEventAt === null) {
      rt.firstEventAt = now;
      this.metrics.duration("TimeToFirstEvent", now - rt.launchStartedAt);
    }
  }

  /* -------------------------------- machine -------------------------------- */

  /** Drive the pure state machine, logging (never throwing on) an illegal edge. */
  applyMachine(rt: SessionRuntime, event: Parameters<typeof transition>[1]): void {
    try {
      rt.machine = transition(rt.machine, event);
    } catch (err) {
      this.logger.warn("illegal_transition", { sessionId: rt.id, error: String(err) });
    }
  }

  /**
   * Persist the runtime's current session status to the durable row. Says what the write did
   * ({@link SessionWrite}): `deleted` means the session was deleted since this worker read it, so
   * nothing was written and the worker must stop (the runtime then reads `deleted` too).
   * `deleting` means a delete was accepted and the write gave the session an active turn, so
   * nothing was written and no turn may start; the runtime is left as it is, for the caller to
   * forget. A write that clears `activeTurnId` is never answered `deleting`.
   */
  async persistSessionStatus(rt: SessionRuntime): Promise<SessionWrite> {
    // Retries on a version conflict: a manual prompt or a wake drain bumps META
    // without changing the status, and losing this write would leave the
    // session looking busy (or idle) when it is not.
    const { result } = await this.repo.patchSession(rt.id, {
      status: rt.machine.session,
      activeTurnId: rt.activeTurnId,
      ...(rt.kiroSessionId ? { kiroSessionId: rt.kiroSessionId } : {}),
    });
    if (result === "deleted") {
      this.learnDeleted(rt);
    }
    return result;
  }

  /** The runtime learns that its session is deleted: the machine is final, and no turn is active. */
  learnDeleted(rt: SessionRuntime): void {
    if (rt.machine.session !== "deleted" && rt.machine.session !== "failed") {
      this.applyMachine(rt, { kind: "deleted" });
    } else {
      rt.machine = { session: "deleted", turn: null };
    }
    rt.activeTurnId = null;
    rt.turnStartedAt = null;
  }

  /* ------------------------------ turn records ----------------------------- */

  /**
   * Write the TURN# row for a turn that is starting, with why it started. A
   * turn started by a GitHub wake also gets a `session.info` event
   * (`rawType: "turn_started"`), so a client reading the event log sees the
   * trigger in place; user turns write the row only. Says `deleted`, and writes
   * nothing, when the session was deleted in the meantime.
   *
   * The row is written only when there is none (ADR 8kq404jn). A row that is there, open and still
   * `not_sent`, is this worker's own: the put that the SDK sent again after an answer was lost. It
   * is taken as written. Any other row (ended, or `sending`) was written by another delivery of the
   * same turn, and the caller must not start it: `{ exists }` says what that row holds.
   */
  async recordTurnStart(
    rt: SessionRuntime,
    turnId: string,
    prompt: string,
    trigger: TurnTrigger,
  ): Promise<"written" | "deleted" | { exists: TurnSend }> {
    const written = await this.repo.putTurn({
      PK: sessionPk(rt.id),
      SK: turnSk(turnId),
      id: turnId,
      sessionId: rt.id,
      prompt,
      status: "running",
      stopReason: null,
      startedAt: new Date(this.now()).toISOString(),
      endedAt: null,
      metering: null,
      trigger,
      // From the start the row says that Kiro has not got the prompt; `markPromptSending` changes
      // it right before the prompt is sent.
      sendState: "not_sent",
    });
    if (written === "deleted") {
      this.learnDeleted(rt);
      return "deleted";
    }
    if (written === "exists") {
      const row = await this.repo.getTurnSend(rt.id, turnId);
      const own =
        row !== null &&
        (row.status === "queued" || row.status === "running") &&
        row.sendState === "not_sent";
      if (!own) {
        return { exists: row ?? { status: "running", stopReason: null } };
      }
    }
    if (trigger.source !== "user") {
      await this.writeEvent(
        rt,
        {
          type: "session.info",
          sessionId: rt.id,
          turnId,
          replay: false,
          rawType: "turn_started",
          kind: "turn_started",
          payload: { trigger: { source: trigger.source, deliveryIds: trigger.deliveryIds } },
        },
        this.now(),
      );
    }
    return "written";
  }

  /**
   * Record, right before the prompt is sent, that it is about to be, with the turn's place in
   * Kiro's history. This is the last write of the turn's start. It stands before the read of the
   * delete mark that precedes the prompt, so that nothing slow comes between that read and the
   * prompt (ADR tdqj4fjt, task 1.3). It costs one conditional `UpdateItem` of the turn row for each
   * turn: 1.6 ms against the AWS Emulator (mean of 200 calls, about that of a `PutItem` or a
   * `GetItem` there) and one write unit for a row under 1 KB (a row with a prompt inline, up to
   * 32 KB, costs one unit for each KB).
   */
  async markPromptSending(
    rt: SessionRuntime,
    turnId: string,
    turnOrdinal: number,
  ): Promise<PromptMark> {
    return this.repo.markPromptSending(rt.id, turnId, turnOrdinal);
  }

  /* -------------------------- follow-up turn (resume) ---------------------- */

  /**
   * Begin a follow-up cloud turn on the runtime: dedupe a redelivered turn id,
   * record the turn id, set the turn id/timing, and drive idle -> running +
   * persist. Returns `duplicate` when the turn is an idempotent no-op, `deleted`
   * when the session was deleted since the caller read it (nothing began), `deleting` when a
   * delete was accepted for it (the repository refuses a turn in a marked session; nothing began
   * either, and the delete command is what ends the session), and `begun` once the turn has
   * begun (the caller then runs it on the engine).
   */
  async beginResume(
    rt: SessionRuntime,
    id: string,
    turnId: string | undefined,
    tid: string,
  ): Promise<"begun" | "duplicate" | "deleted" | "deleting"> {
    // Idempotency: a redelivered `prompt` command (SQS at-least-once, or a
    // visibility-timeout redelivery) must NOT start a second turn. When a turn
    // id is supplied (the command carries one) and we have already accepted it,
    // this is a logged no-op -- never a duplicate turn and never a mid-turn
    // re-dispatch. A dedupe is only meaningful with a stable turn id from the
    // command; a bare prompt with no id is always a fresh turn.
    if (turnId !== undefined && rt.issuedTurns.has(turnId)) {
      this.logger.info("prompt_idempotent_skip", { sessionId: id, turnId });
      return "duplicate";
    }
    this.recordIssuedTurn(rt, tid);

    rt.activeTurnId = tid;
    rt.turnStartedAt = this.now();
    this.applyMachine(rt, { kind: "prompt.sent" });
    let written: SessionWrite;
    try {
      written = await this.persistSessionStatus(rt);
    } catch (err) {
      // The write that gives the session its turn failed, and the command is delivered again. The
      // turn id must not stay in `issuedTurns`: the redelivery would take it for a turn that began
      // and skip it, and the prompt would be lost without a word. The session is read afresh by the
      // redelivery (`refresh`), so the machine needs no undoing here.
      rt.issuedTurns.delete(tid);
      throw err;
    }
    switch (written) {
      case "written":
      case "missing": // As before the mark: a row that is gone is not a refusal.
        return "begun";
      case "deleted":
        return "deleted";
      case "deleting":
        return "deleting";
      default: {
        // A new answer of the repository fails to compile here: read it before a turn begins.
        const unhandled: never = written;
        return unhandled;
      }
    }
  }

  /* ------------------------------ idempotency ------------------------------ */

  /**
   * Record a follow-up turn id for idempotency, evicting the oldest id once the
   * set reaches {@link MAX_ISSUED_TURNS} so it never grows without bound over a
   * long-lived session. A Set preserves insertion order, so the first key is the
   * oldest.
   */
  recordIssuedTurn(rt: SessionRuntime, turnId: string): void {
    rt.issuedTurns.add(turnId);
    while (rt.issuedTurns.size > MAX_ISSUED_TURNS) {
      const oldest = rt.issuedTurns.values().next().value;
      if (oldest === undefined) {
        break;
      }
      rt.issuedTurns.delete(oldest);
    }
  }

  /**
   * Decide whether a launch for this session has ALREADY been issued, so a
   * redelivery is a no-op. True when either the in-memory runtime has already
   * launched (still-present case) OR the durable session row is past
   * 'provisioning' / already carries a kiroSessionId (runtime-reset case, e.g.
   * a fresh Lambda container where the row survived but the runtime map did not).
   */
  async launchAlreadyIssued(id: string, rt: SessionRuntime): Promise<boolean> {
    if (rt.launched || rt.kiroSessionId !== null) {
      return true;
    }
    const item = await this.repo.getSession(id);
    if (!item) {
      return false;
    }
    return item.status !== "provisioning" || item.kiroSessionId !== null;
  }

  /* ------------------------- unsupported operations ------------------------ */

  /**
   * Resolve a follow-up `prompt`/`steer` against a possibly-busy cloud session
   * into one of: a logged idempotent no-op (already-issued turn id), a fresh
   * prompt (idle session -> the caller should start a new turn), a quiet
   * rejection (`whenBusy=reject`), or a LOUD {@link UnsupportedCloudOperationError}
   * (a mid-turn steer). A prompt sent with `whenBusy=queue` never gets here: the
   * consumer stores it on the session's queue first (see service/queue.ts). This
   * encodes the "a cloud turn is effectively non-interactive" rule in ONE place.
   * Does NOT mutate the machine.
   *
   * `queueOpen` says prompts are queued (or about to start): the session counts
   * as busy then, so a steer or a reject cannot start a turn ahead of them.
   */
  classifySteer(
    rt: SessionRuntime,
    id: string,
    whenBusy: "steer" | "reject",
    turnId: string | undefined,
    queueOpen = false,
  ): "idempotent" | "prompt" | "reject" {
    // Idempotency for a redelivered `prompt` command (which routes through
    // steer): if this turn id was already accepted, it is a logged no-op --
    // never a duplicate turn and never a mid-turn re-dispatch as a steer.
    // The guard runs BEFORE the busy check so a redelivery that lands mid-turn
    // is not reinterpreted as a steer. Checked here (not only in beginResume) so
    // it also covers the just-settled-into-idle case.
    if (turnId !== undefined && rt.issuedTurns.has(turnId)) {
      this.logger.info("prompt_idempotent_skip", { sessionId: id, turnId });
      return "idempotent";
    }

    const busy = rt.machine.turn === "running" || queueOpen;
    if (!busy) {
      // Idle session: a follow-up is a new prompt (session/prompt).
      return "prompt";
    }
    if (whenBusy === "reject") {
      this.logger.info("steer_rejected", { sessionId: id });
      return "reject";
    }
    // Mid-turn steering is NOT supported on a cloud session: the turn runs in
    // Kiro's sandbox and the engine that started it may already be gone (a
    // detached turn), so there is nothing to steer. Reject LOUDLY (sentinel
    // error -> the consumer logs + persists a client-visible rejection event +
    // acks the message) instead of looping the command through SQS redelivery;
    // the user should wait for the turn to settle, then send a new prompt (or
    // queue it with whenBusy=queue). The queue is not touched.
    this.logger.warn("steer_unsupported_cloud", { sessionId: id, queueOpen });
    throw new UnsupportedCloudOperationError(
      "steer",
      queueOpen && rt.machine.turn !== "running"
        ? "prompts are queued for this cloud session and it cannot take a steer; send the prompt with whenBusy=queue to run it after them"
        : "mid-turn steering is not supported for cloud sessions; wait for the turn to complete, then send a new prompt, or send it with whenBusy=queue",
    );
  }

  /**
   * Classify a cancel against a cloud session. Returns "no_active_turn" when no
   * turn is running (a logged no-op); otherwise throws a LOUD
   * {@link UnsupportedCloudOperationError} because a turn running in Kiro's
   * sandbox cannot be cancelled from here, and faking a cancelling state would
   * be worse than a clean rejection. Does NOT mutate the machine; the turn
   * settles on its own.
   */
  classifyCancel(rt: SessionRuntime, id: string): "no_active_turn" {
    if (rt.machine.turn !== "running") {
      this.logger.info("cancel_no_active_turn", { sessionId: id });
      return "no_active_turn";
    }
    this.logger.warn("cancel_unsupported_cloud", { sessionId: id });
    throw new UnsupportedCloudOperationError(
      "cancel",
      "cancellation is not supported for cloud sessions; the in-flight turn will run to completion",
    );
  }

  /**
   * Persist a client-visible rejection for an operation that cannot be honored
   * for a cloud session (mid-turn steer/cancel, or adopt). This runs OFF the command-dispatch error path (the
   * consumer calls it after catching an {@link UnsupportedCloudOperationError})
   * so a polling client sees, via GET /v1/sessions/{id}/events, WHY the
   * operation did nothing instead of silence -- WITHOUT turning the SQS message
   * into a redelivery loop. It does NOT mutate the state machine (an in-flight
   * turn keeps running and settles on its own). `payload.source` stays
   * "chat-cloud" because clients already read these events.
   */
  async recordUnsupportedRejection(
    rt: SessionRuntime,
    operation: string,
    reason: string,
    turnId: string | null = rt.activeTurnId,
  ): Promise<void> {
    await this.writeEvent(
      rt,
      {
        type: "turn.failed",
        sessionId: rt.id,
        turnId,
        replay: false,
        rawType: "operation_rejected",
        failureReason: "generic",
        payload: { source: "chat-cloud", operation, reason },
      },
      this.now(),
    );
  }
}

/** The launch arguments a cloud launch turn carries. */
export interface CloudLaunchArgs {
  /** The first turn's id the API minted and stored on the queue; absent on older commands. */
  turnId?: string;
  prompt: string;
  repos: string[];
  mode?: string;
  model?: string;
  effort?: string;
}

/**
 * What the stored record says about a turn's prompt when its command is delivered again, as far as
 * the bridge can tell (ADR 8kq404jn on what is stored for a turn before its prompt is sent):
 *
 *  - `never_sent`: there is no row, or the row says `not_sent`. Kiro never got the prompt.
 *  - `may_be_sent`: the row says `sending`. The worker was about to send it, with the turn's place
 *    in Kiro's history (`turnOrdinal`), and may have. A catch-up looks for the turn at that place.
 *  - `unknown`: an open row without the field, written by a worker of the version before. Nothing
 *    is known, and the turn is caught up as before: the replay's last turn.
 *
 * A row that has ended says nothing about its prompt here: the caller reads its status.
 */
export function sendOf(turn: TurnSend | null): "never_sent" | "may_be_sent" | "unknown" {
  if (turn === null || turn.sendState === "not_sent") {
    return "never_sent";
  }
  return turn.sendState === "sending" ? "may_be_sent" : "unknown";
}

export function stateOf(item: SessionMetaItem): MachineState {
  if (item.status === "deleted" || item.status === "failed" || item.status === "provisioning") {
    return { session: item.status, turn: null };
  }
  if (item.status === "awaiting_permission") {
    return { session: "awaiting_permission", turn: "running" };
  }
  if (item.status === "running") {
    return { session: "running", turn: "running" };
  }
  return { session: "idle", turn: null };
}
