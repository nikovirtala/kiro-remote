/**
 * What happens when a turn settles and the session returns to idle.
 *
 * ONE helper, {@link TurnSettler.settled}, is called from every place the
 * consumer settles a turn (a live turn finishing, a failed turn, a catch-up
 * finishing, a launch that never provisioned). It
 *
 *  1. closes the TURN# row,
 *  2. asks the GitHub consumer to harvest the turn's events for PR links;
 *     when the turn that just completed was a post-merge wake and
 *     autoCloseOnMerge is on, the harvest message carries `autoClose` and the
 *     consumer deletes the session unless a linked PR is still open (and
 *     drains the inbox itself), so step 3 is skipped here,
 *  3. starts the session's next queued prompt (whenBusy "queue"), if any, and otherwise
 *     drains its inbox, so a wake that arrived while the turn ran becomes the next turn (or is
 *     dropped when the session failed). Queued prompts go first and in order, and an automatic
 *     close waits until none is left: it is owed (META `closeAfterQueue`) and decided again when
 *     the queue is empty. The bridge also owes a close that met a running turn (a followed or a
 *     detached one, queued or not): every turn that ends comes through here, whether a live turn,
 *     a failed one or a catch-up, and reads the flag, so the close is decided again after it.
 *
 * The first ending of a turn stands. When the turn had ended already and the session is deleted,
 * the settle stops at once, without a harvest, an automatic close, a drain or a log line, and says
 * so (`session_deleted`): the caller, which knows the runtime, owns that late finish.
 *
 * It never throws: the turn is already settled, and a hiccup here must not
 * make SQS redeliver the command. Pending inbox items are retried by the next
 * drain, which every later settle and every webhook runs.
 */

import {
  type CommandQueue,
  drainInbox,
  drainQueuedPrompts,
  type GithubQueue,
  isLockedStatus,
  openQueuedPrompts,
  type QueueDrainResult,
  type Repository,
} from "@nikovirtala/kiro-remote-core";
import type { Logger } from "./logger.ts";
import type { Metrics } from "./metrics.ts";

export type SettleOutcome = "completed" | "failed" | "session_failed";

export interface SettleDeps {
  repo: Repository;
  logger: Logger;
  metrics: Metrics;
  /** Absent when the GitHub feature is off: the hook then does nothing but close the TURN# row. */
  queue?: CommandQueue;
  githubQueue?: GithubQueue;
  now: () => number;
  newId?: () => string;
}

export class TurnSettler {
  private readonly d: SettleDeps;

  constructor(deps: SettleDeps) {
    this.d = deps;
  }

  async settled(args: {
    sessionId: string;
    turnId: string | null;
    outcome: SettleOutcome;
    stopReason?: string;
    /** META eventSeq when the turn began (the harvest scans events after it). */
    afterSeq?: number;
  }): Promise<"settled" | "session_deleted"> {
    const { repo, logger } = this.d;
    const { sessionId, turnId, outcome } = args;
    let autoClose = false;
    let sinceTurnId: string | undefined;
    try {
      if (turnId) {
        const turn = await repo.getTurn(sessionId, turnId);
        autoClose = outcome === "completed" && turn?.trigger?.autoClose === true;
        const ended = await repo.finishTurn(sessionId, turnId, {
          status: outcome === "completed" ? "completed" : "failed",
          stopReason: args.stopReason ?? null,
        });
        if (ended === "already_ended") {
          const session = await repo.getSession(sessionId);
          if (session && isLockedStatus(session.status)) {
            return "session_deleted";
          }
        }
      }
    } catch (err) {
      logger.warn("settle_turn_record_failed", { sessionId, turnId, error: String(err) });
    }

    if (!this.d.queue) {
      return "settled";
    }

    // Prompts still queued: no automatic close (it is owed, and decided again once the queue is
    // empty), and the next prompt starts. When nothing is queued and a close is owed, it is due.
    let queued = 0;
    try {
      queued = (await openQueuedPrompts(this.d, sessionId)).length;
      if (queued > 0 && autoClose) {
        // Owed after this turn: the turns that run for the queue are harvested from here.
        await this.oweClose(sessionId, turnId ?? undefined);
        autoClose = false;
      } else if (queued === 0 && outcome !== "session_failed" && turnId) {
        const session = await repo.getSession(sessionId);
        if (session?.closeAfterQueue === true) {
          // Due only when the clearing was written: a session deleted since the read has nothing to
          // close. The turn the close was decided after goes with the flag, and is sent on.
          // Two settles can both have read the flag: the one whose clear finds nothing owed asks for
          // nothing (the other asked, with the turn), unless its own turn asks for the close.
          const taken = await repo.takeOwedClose(sessionId);
          autoClose = taken.result === "written" && (taken.wasOwed || autoClose);
          if (autoClose && taken.wasOwed) {
            logger.info("auto_close_due_queue_empty", {
              sessionId,
              sinceTurnId: taken.sinceTurnId ?? null,
            });
            sinceTurnId = taken.sinceTurnId;
          }
        }
      }
    } catch (err) {
      // Not knowing the queue, do not close: the session stays until a later turn decides.
      autoClose = false;
      logger.warn("settle_hook_failed", { sessionId, turnId, step: "queue", error: String(err) });
    }

    try {
      if (autoClose && turnId && this.d.githubQueue) {
        // Whether to close is decided after the harvest: the agent may have
        // opened a follow-up PR in this very turn, and the session must then
        // stay. The consumer drains the inbox if it keeps the session.
        await this.d.githubQueue.send({
          kind: "harvest",
          sessionId,
          turnId,
          afterSeq: args.afterSeq ?? 0,
          autoClose: true,
          // The close was decided after an earlier turn and put off: every turn since is harvested.
          ...(sinceTurnId !== undefined && sinceTurnId !== turnId ? { sinceTurnId } : {}),
        });
        logger.info("auto_close_requested", { sessionId, turnId });
        return "settled";
      }
      if (autoClose) {
        await this.autoClose(sessionId, turnId);
        return "settled";
      }
      if (turnId && outcome !== "session_failed" && this.d.githubQueue) {
        await this.d.githubQueue.send({
          kind: "harvest",
          sessionId,
          turnId,
          afterSeq: args.afterSeq ?? 0,
        });
      }
    } catch (err) {
      logger.warn("settle_hook_failed", { sessionId, turnId, step: "harvest", error: String(err) });
    }

    if (queued > 0) {
      await this.drainQueue(sessionId);
    }
    try {
      await this.drain(sessionId);
    } catch (err) {
      logger.warn("settle_hook_failed", { sessionId, turnId, step: "drain", error: String(err) });
    }
    return "settled";
  }

  /** Whether this consumer can send the command that starts a queued prompt (COMMAND_QUEUE_URL is set). */
  get canDrainQueue(): boolean {
    return this.d.queue !== undefined;
  }

  /**
   * Record that an automatic close is owed once the queue is empty, with the turn it was decided
   * after (kept from the first close when one is owed already).
   */
  private async oweClose(sessionId: string, sinceTurnId?: string): Promise<void> {
    const owed = await this.d.repo.markCloseOwed(sessionId, { sinceTurnId });
    if (owed !== "written") {
      // Marked (the delete goes on), deleted or gone: nothing is owed.
      return;
    }
    this.d.logger.info("auto_close_deferred_queue", {
      sessionId,
      sinceTurnId: sinceTurnId ?? null,
    });
  }

  /**
   * Start the session's oldest queued prompt (or fail them when the session is gone). Throws when
   * the prompt command cannot be sent, so a caller that is itself retried can retry.
   */
  async drainQueueOrThrow(sessionId: string): Promise<QueueDrainResult> {
    const { repo, queue, metrics, logger } = this.d;
    if (!queue) {
      throw new Error("no command queue configured (set COMMAND_QUEUE_URL)");
    }
    const result = await drainQueuedPrompts(
      { repo, queue, now: this.d.now, ...(this.d.newId ? { newId: this.d.newId } : {}) },
      sessionId,
    );
    switch (result.status) {
      case "delivered":
        metrics.count("QueuedPromptsDelivered", 1);
        logger.info("queued_prompt_enqueued", { sessionId, turnId: result.turnId });
        break;
      case "failed":
        metrics.count("QueuedPromptsFailed", result.failed, { reason: result.reason });
        break;
      case "busy":
      case "in_flight":
      case "contended":
        logger.info("queue_drain_deferred", { sessionId, status: result.status });
        break;
      case "empty":
        break;
    }
    return result;
  }

  /** {@link drainQueueOrThrow} for a settle: never throws, a later drain retries. */
  async drainQueue(sessionId: string): Promise<void> {
    try {
      await this.drainQueueOrThrow(sessionId);
    } catch (err) {
      this.d.logger.warn("settle_hook_failed", {
        sessionId,
        step: "queue_drain",
        error: String(err),
      });
    }
  }

  /**
   * Ask the GitHub consumer to decide an automatic close again, for `turnId` (the session's last
   * turn): the message that the end of a post-merge turn sends. It scans the whole log of that
   * turn (`afterSeq` 0), so a pull request the turn opened is linked before the decision even when
   * the turn's own harvest has not run yet; linking is idempotent. False when this consumer has no
   * GitHub queue (the feature is off): nothing can decide, and the session stays. Throws when the
   * message cannot be sent, so a caller that is itself retried retries.
   */
  async askForDecision(sessionId: string, turnId: string, sinceTurnId?: string): Promise<boolean> {
    if (!this.d.githubQueue) {
      return false;
    }
    await this.d.githubQueue.send({
      kind: "harvest",
      sessionId,
      turnId,
      afterSeq: 0,
      autoClose: true,
      // Every turn since the one the close was decided after is harvested, not only the last.
      ...(sinceTurnId !== undefined ? { sinceTurnId } : {}),
    });
    return true;
  }

  /** Drop every pending inbox item of a session (deleted, auto-closed). A no-op when the feature is off. */
  async dropPending(sessionId: string, reason: string): Promise<void> {
    if (!this.d.queue) {
      return;
    }
    try {
      const pending = await this.d.repo.queryInbox(sessionId, { status: "pending" });
      if (pending.length === 0) {
        return;
      }
      const dropped = await this.d.repo.dropInbox(
        sessionId,
        pending.map((i) => i.id),
        reason,
      );
      this.d.metrics.count("WakesDropped", dropped, { reason });
    } catch (err) {
      this.d.logger.warn("settle_hook_failed", { sessionId, step: "drop", error: String(err) });
    }
  }

  /**
   * Ask for a drain of the inbox at `dueAt` (ms) plus 2 seconds, as a delayed message on the GitHub
   * queue (`enqueueWake` holds a debounced item the same way), so that a wake item that is not due
   * yet is taken when it is. SQS delays a message 15 minutes at most, which is more than the longest
   * wait of a wake that was not sent (14 minutes). Throws when the message cannot be sent, so that a
   * caller that is itself retried retries. A no-op when the GitHub feature is off (no wakes then).
   */
  async drainLater(sessionId: string, dueAt: number): Promise<void> {
    if (!this.d.githubQueue) {
      return;
    }
    const delaySeconds = Math.ceil(Math.max(0, dueAt - this.d.now()) / 1000) + 2;
    await this.d.githubQueue.send({ kind: "drain", sessionId }, delaySeconds);
    this.d.logger.info("wake_drain_scheduled", { sessionId, delaySeconds });
  }

  /** Drain now (used when a wake turn could not start); never throws. */
  async drainSoon(sessionId: string): Promise<void> {
    try {
      await this.drain(sessionId);
    } catch (err) {
      this.d.logger.warn("settle_hook_failed", { sessionId, step: "drain", error: String(err) });
    }
  }

  /**
   * autoCloseOnMerge without a GitHub queue to decide after the harvest (not a
   * deployed configuration; the feature always has both queues): close now.
   */
  private async autoClose(sessionId: string, settledTurnId: string | null): Promise<void> {
    const { repo, queue, logger } = this.d;
    const session = await repo.getSession(sessionId);
    if (!queue || !session) {
      return;
    }
    // The close names the turn it was decided after: the one that settled here, and not whatever is
    // last now. The wakes are dropped where it is carried out (the bridge's delete command), not
    // here (DL-16).
    await queue.enqueue({
      kind: "delete",
      sub: session.createdBy,
      sessionId,
      commandId: this.d.newId?.() ?? crypto.randomUUID(),
      source: "webhook",
      ...(settledTurnId !== null ? { afterTurnId: settledTurnId } : {}),
    });
    logger.info("auto_close_on_merge", { sessionId, afterTurnId: settledTurnId });
  }

  private async drain(sessionId: string): Promise<void> {
    const { repo, queue, logger, metrics } = this.d;
    if (!queue) {
      return;
    }
    const result = await drainInbox(
      {
        repo,
        queue,
        now: this.d.now,
        ...(this.d.newId ? { newId: this.d.newId } : {}),
      },
      sessionId,
    );
    switch (result.status) {
      case "delivered":
        metrics.count("WakesDelivered", result.inboxIds.length);
        logger.info("wake_turn_enqueued", {
          sessionId,
          turnId: result.turnId,
          items: result.inboxIds.length,
        });
        break;
      case "dropped":
        metrics.count("WakesDropped", result.dropped, { reason: result.reason });
        break;
      case "contended":
      case "limit":
      case "busy":
      case "not_due":
      case "empty":
        if (result.status !== "empty") {
          logger.info("wake_drain_deferred", { sessionId, status: result.status });
        }
        break;
    }
  }
}
