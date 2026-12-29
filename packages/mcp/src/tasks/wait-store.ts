/**
 * {@link TaskStore} for the `wait` kind (task-id.ts): a task that follows a session's wait for a
 * pull request, from kiro_wait_for_pull_request to the end of the wake turn the merge (or close)
 * causes, so an orchestrator can chain sessions on a merge without polling the change feed.
 *
 * A wait fires in one transaction: its row is deleted and an inbox item keyed by the PR is
 * written (pr_wait_merged, pr_wait_closed or pr_wait_gone). A drain later claims the item for
 * the wake turn; a wake that cannot start goes back to pending and runs later under a new turn
 * id. So the task follows the wait row, then the item, then the item's turn, all read as the
 * caller (`getWaitState`, `getTurn`), and keeps no state of its own. The wait's registration time
 * (`since`, in the task id) tells this wait's wake from an earlier wait's for the same PR.
 */

import type { ErrorV2 } from "@modelcontextprotocol/ext-tasks/core/v2";
import type { DetailedTask, InputResponses, Task } from "@modelcontextprotocol/server/ext/tasks";
import type { ClientTurn, ClientWaitState } from "@nikovirtala/kiro-remote-api";
import { type Principal, WAKE_UNSENT_MAX_ATTEMPTS } from "@nikovirtala/kiro-remote-core";
import type { ToolClient } from "../client.ts";
import {
  readTranscript,
  TRANSCRIPT_HELD_MESSAGE,
  TRANSCRIPT_INCOMPLETE_NOTE,
  TRANSCRIPT_UNCONFIRMED_MESSAGE,
  transcriptReadiness,
} from "../events.ts";
import { TASK_KIND_DEFAULTS } from "./constants.ts";
import { type CreateTaskParams, TaskNotDurableError, type TaskStore } from "./store.ts";
import { decodeTaskId, encodeTaskId, type WaitTaskRef } from "./task-id.ts";
import { deletedSessionWords, isSessionGone } from "./turn-store.ts";

/** JSON-RPC internal error: the code a failed task carries. */
const INTERNAL_ERROR = -32603;

export interface WaitTaskStoreDeps {
  client: Pick<ToolClient, "getWaitState" | "getTurn" | "getEvents" | "stopWaitingForPullRequest">;
  /** The caller of this request; every read runs as them. */
  principal: () => Principal;
  now?: () => number;
}

/** Where a wait task stands: the task, plus what it read. */
interface Snapshot {
  task: DetailedTask;
  state: ClientWaitState;
  turn: ClientTurn | null;
}

const OUTCOME_WORDS = {
  merged: "merged",
  closed: "was closed",
  gone: "can no longer be read",
} as const;

/** The later of two ISO times, so a task never says it changed before it was created. */
const later = (a: string, b: string | null | undefined): string => (b && b > a ? b : a);

export class WaitTaskStore implements TaskStore {
  readonly #client: WaitTaskStoreDeps["client"];
  readonly #principal: () => Principal;
  readonly #now: () => number;

  constructor(deps: WaitTaskStoreDeps) {
    this.#client = deps.client;
    this.#principal = deps.principal;
    this.#now = deps.now ?? Date.now;
  }

  /**
   * Make the task for `context.sessionId` / `context.pr`, the wait registered at `context.since`
   * (ISO-8601, the wait's createdAt). The wait must be readable before this resolves.
   */
  async create(params: CreateTaskParams): Promise<Task> {
    const { sessionId, pr, since } = params.context ?? {};
    const sinceMs = typeof since === "string" ? Date.parse(since) : Number.NaN;
    if (typeof sessionId !== "string" || typeof pr !== "string" || !Number.isFinite(sinceMs)) {
      throw new TaskNotDurableError(
        "a wait task needs the session id, the pr and when it was registered",
      );
    }
    const ref = decodeTaskId(
      encodeTaskId({
        kind: "wait",
        sessionId,
        pr,
        sinceMs,
        createdAtMs: this.#now(),
        ttlMs: params.ttlMs,
      }),
    );
    const snapshot = ref?.kind === "wait" ? await this.#snapshot(ref) : undefined;
    if (!snapshot) {
      throw new TaskNotDurableError("the wait cannot be read, so it cannot back a task");
    }
    // The same rule as in `get`: a handle never says completed for a task that the next poll holds.
    const settled = await this.#settled(ref as WaitTaskRef, snapshot);
    const { result: _result, ...handle } = settled as DetailedTask & { result?: unknown };
    return {
      ...handle,
      pollIntervalMs: params.pollIntervalMs ?? TASK_KIND_DEFAULTS.wait.pollIntervalMs,
    } as Task;
  }

  async get(taskId: string): Promise<DetailedTask | undefined> {
    const ref = this.#resolve(taskId);
    const snapshot = ref ? await this.#snapshot(ref) : undefined;
    if (!ref || !snapshot) {
      return undefined;
    }
    return this.#settled(ref, snapshot);
  }

  /** The task as `get` answers it: held while the wake turn's ending event is unread, else with its text. */
  async #settled(ref: WaitTaskRef, snapshot: Snapshot): Promise<DetailedTask> {
    if (snapshot.task.status !== "completed" || !snapshot.state.wake?.turnId) {
      return snapshot.task;
    }
    // The answer is the wake turn's final text, from the same code kiro_get_transcript uses.
    const turnId = snapshot.state.wake.turnId;
    let text: string;
    let unconfirmed = false;
    try {
      const { transcript, ended, newestEventAt } = await readTranscript(
        this.#client as ToolClient,
        this.#principal(),
        ref.sessionId,
        { untilEnded: turnId },
      );
      const readiness = transcriptReadiness({
        ended,
        turnId,
        turnEndedAt: snapshot.turn?.endedAt ?? null,
        now: this.#now(),
        newestEventAt,
      });
      if (readiness === "held") {
        // The wake turn's record has ended, but its ending event is not read: text of the turn may
        // be behind a gap or not returned yet, and a result now could be cut short for good. Not
        // ready; the client polls again. The wait ends TRANSCRIPT_ENDING_WAIT_MS after the record
        // ended, whatever opens in the log meanwhile or after: completed is final.
        return {
          ...snapshot.task,
          status: "working",
          statusMessage: TRANSCRIPT_HELD_MESSAGE,
        } as DetailedTask;
      }
      unconfirmed = readiness === "unconfirmed";
      text = transcript.turns.find((t) => t.turnId === turnId)?.text ?? "";
    } catch (err) {
      if (!isSessionGone(err)) {
        throw err;
      }
      // Deleted between the reads: the answer went with the session.
      return failed(ref, snapshot.state, "session_deleted", "The session was deleted.");
    }
    const said = unconfirmed ? `${text}${TRANSCRIPT_INCOMPLETE_NOTE}` : text;
    const structuredContent = {
      sessionId: ref.sessionId,
      pr: snapshot.state.pr,
      outcome: snapshot.state.wake.outcome,
      turnId,
      // One string in both places; it says so itself when the turn's last event was not found.
      text: said,
      ...(unconfirmed ? { incomplete: true as const } : {}),
    };
    return {
      ...snapshot.task,
      status: "completed",
      ...(unconfirmed ? { statusMessage: TRANSCRIPT_UNCONFIRMED_MESSAGE } : {}),
      result: {
        resultType: "complete",
        content: [{ type: "text", text: said }],
        structuredContent,
      },
    } as DetailedTask;
  }

  /** Acknowledge an update: a wait never asks for input, so only the task's existence is checked. */
  async update(taskId: string, _inputResponses: InputResponses): Promise<boolean> {
    const ref = this.#resolve(taskId);
    return ref !== undefined && (await this.#snapshot(ref)) !== undefined;
  }

  /**
   * Stop waiting while the wait is still registered (the same call as
   * kiro_stop_waiting_for_pull_request); the task then reads cancelled. Once the wait fired, the
   * wake is the session's and is not stopped: the cancel is acknowledged and changes nothing.
   */
  async cancel(taskId: string): Promise<boolean> {
    const ref = this.#resolve(taskId);
    const snapshot = ref ? await this.#snapshot(ref) : undefined;
    if (!ref || !snapshot) {
      return false;
    }
    if (snapshot.state.waiting) {
      try {
        await this.#client.stopWaitingForPullRequest(this.#principal(), ref.sessionId, {
          pr: ref.pr,
        });
      } catch {
        // The wait fired (or was removed) between the read and the call: nothing left to stop.
      }
    }
    return true;
  }

  /** The wait task a string names, unless it is another kind, not one of ours, or past its TTL. */
  #resolve(taskId: string): WaitTaskRef | undefined {
    const ref = decodeTaskId(taskId);
    if (ref?.kind !== "wait") {
      return undefined;
    }
    return ref.ttlMs !== null && this.#now() - ref.createdAtMs > ref.ttlMs ? undefined : ref;
  }

  async #snapshot(ref: WaitTaskRef): Promise<Snapshot | undefined> {
    const state = await this.#client.getWaitState(
      this.#principal(),
      ref.sessionId,
      ref.pr,
      new Date(ref.sinceMs).toISOString(),
    );
    if (!state) {
      return undefined;
    }
    const turnId = state.wake?.status === "delivered" ? state.wake.turnId : null;
    const turn = turnId
      ? await this.#client.getTurn(this.#principal(), ref.sessionId, turnId)
      : null;
    return { task: taskForWait(ref, state, turn), state, turn };
  }
}

function base(ref: WaitTaskRef, state: ClientWaitState, turn: ClientTurn | null) {
  const createdAt = new Date(ref.createdAtMs).toISOString();
  return {
    taskId: encodeTaskId(ref),
    createdAt,
    lastUpdatedAt: later(later(createdAt, state.wake?.createdAt), turn?.endedAt ?? turn?.startedAt),
    ttlMs: ref.ttlMs,
  };
}

function failed(
  ref: WaitTaskRef,
  state: ClientWaitState,
  reason: string,
  message: string,
  turn: ClientTurn | null = null,
): DetailedTask {
  const error: ErrorV2 = {
    code: INTERNAL_ERROR,
    message,
    data: {
      sessionId: ref.sessionId,
      pr: state.pr,
      ...(state.wake ? { outcome: state.wake.outcome } : {}),
      ...(turn ? { turnId: turn.id } : {}),
      reason,
    },
  };
  return {
    ...base(ref, state, turn),
    status: "failed",
    statusMessage: message,
    error,
  } as DetailedTask;
}

/**
 * The task a wait is in, from the wait, its wake and the wake's turn (the whole mapping, one
 * place). A completed task here has no result yet; {@link WaitTaskStore.get} adds the wake turn's
 * text.
 */
export function taskForWait(
  ref: WaitTaskRef,
  state: ClientWaitState,
  turn: ClientTurn | null,
): DetailedTask {
  const working = (statusMessage: string) =>
    ({ ...base(ref, state, turn), status: "working", statusMessage }) as DetailedTask;
  const { wake } = state;
  if (!wake) {
    if (state.waiting) {
      return working(`Waiting for ${state.pr} to merge or close.`);
    }
    if (state.sessionStatus === "deleted") {
      return failed(
        ref,
        state,
        "session_deleted",
        "The session was deleted before the pull request merged or closed.",
      );
    }
    return {
      ...base(ref, state, turn),
      status: "cancelled",
      statusMessage: "The wait was removed before the pull request merged or closed.",
    } as DetailedTask;
  }
  const fired = `${state.pr} ${OUTCOME_WORDS[wake.outcome]}`;
  if (wake.status === "dropped") {
    const reason = wake.dropReason ?? "dropped";
    if (reason === "not_sent") {
      return failed(
        ref,
        state,
        reason,
        `${fired}, but the wake was dropped: its prompt could not be sent to the session in ${wake.unsentAttempts ?? WAKE_UNSENT_MAX_ATTEMPTS} tries. The session stays open.`,
      );
    }
    return failed(ref, state, reason, `${fired}, but the wake was dropped: ${reason}.`);
  }
  if (wake.status === "pending") {
    if ((wake.unsentAttempts ?? 0) > 0) {
      return working(
        `${fired}; the wake could not be sent to the session (try ${wake.unsentAttempts} of ${WAKE_UNSENT_MAX_ATTEMPTS}) and is sent again${wake.notBefore ? ` after ${wake.notBefore}` : ""}.`,
      );
    }
    return working(`${fired}; the wake waits for the session to be idle.`);
  }
  if (!turn) {
    // Claimed by a drain; the bridge has not written the turn yet.
    return working(`${fired}; the wake turn is starting.`);
  }
  switch (turn.status) {
    case "completed":
      return { ...base(ref, state, turn), status: "completed" } as DetailedTask;
    case "cancelled":
      return { ...base(ref, state, turn), status: "cancelled" } as DetailedTask;
    case "failed":
    case "refused": {
      const reason = turn.stopReason ?? turn.status;
      if (reason === "not_sent" && state.sessionStatus !== "deleted") {
        // Kiro never got the wake turn's prompt, and its items are about to go back to pending
        // for another try (or to be dropped at the last): not the end of the wait yet. In a deleted
        // session nothing tries again (the worker may have died before it released the items, and
        // the delete came first), so that is the end.
        return working(`${fired}; the wake could not be sent to the session and is tried again.`);
      }
      if (reason === "not_sent") {
        return failed(
          ref,
          state,
          reason,
          `${fired}, but the wake could not be sent to the session, and the session was deleted.`,
          turn,
        );
      }
      // A deleted session reports a turn that had completed as failed too: say which it was.
      const message =
        reason === "session_deleted"
          ? `${fired}. ${deletedSessionWords(turn)}`
          : `${fired}, and the wake turn failed: ${reason}.`;
      return failed(ref, state, reason, message, turn);
    }
    default:
      return working(`${fired}; the wake turn is running.`);
  }
}
