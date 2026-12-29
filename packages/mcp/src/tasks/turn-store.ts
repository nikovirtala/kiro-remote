/**
 * {@link TaskStore} backed by the Kiro turn records, not by a table of its own.
 *
 * A task stands for one turn of one session. Its id names the session and the
 * turn ({@link encodeTaskId}), and every read goes to the same records
 * `GET /sessions/{id}/turns/{turnId}` reads: the turn row, or the prompt row
 * while the prompt still waits on the session's queue. That is what makes the
 * store stateless (the Lambda keeps nothing between requests) and what makes a
 * task durable: every prompt kiro_send_prompt accepts has its queue row before
 * the call answers (see {@link TurnTaskStore.create}).
 *
 * Ownership is the access check. Reads go through the caller's own
 * {@link Principal}, and an unknown session, someone else's session and a
 * missing turn all answer `undefined`, so a task id never reveals whether it
 * exists. A caller that lacks the `sessions:read` scope gets the usual
 * insufficient_scope error, before any record is looked at.
 */

import type { ErrorV2 } from "@modelcontextprotocol/ext-tasks/core/v2";
import type { DetailedTask, InputResponses, Task } from "@modelcontextprotocol/server/ext/tasks";
import type { ClientTurn } from "@nikovirtala/kiro-remote-api";
import {
  isSessionDeletingRefusal,
  type Principal,
  SessionNotFoundError,
} from "@nikovirtala/kiro-remote-core";
import type { ToolClient } from "../client.ts";
import {
  readTranscript,
  TRANSCRIPT_HELD_MESSAGE,
  TRANSCRIPT_INCOMPLETE_NOTE,
  TRANSCRIPT_UNCONFIRMED_MESSAGE,
  transcriptReadiness,
} from "../events.ts";
import { HttpClientError } from "../http-client.ts";
import { TASK_POLL_INTERVAL_MS } from "./constants.ts";
import { type CreateTaskParams, TaskNotDurableError, type TaskStore } from "./store.ts";
import { decodeTaskId, encodeTaskId, type TurnTaskRef } from "./task-id.ts";

/** JSON-RPC internal error: the code a failed task carries. */
const INTERNAL_ERROR = -32603;

/** What became of a turn whose session was deleted, in words. See {@link deletedSessionWords}. */
export const SESSION_DELETED_WORDS = {
  ran: "The session was deleted while the turn ran.",
  ended: "The session was deleted after the turn had ended.",
  neverRan: "The session was deleted before the prompt ran.",
  /** A server that does not say which of the three it was. */
  unknown: "The session was deleted.",
} as const;

/**
 * The words for a turn that reads `failed` with `session_deleted`, from the record the server read
 * it from. `endedBeforeDelete` says that the turn had ended (true) or that the delete ended it
 * (false). Without it, a prompt read from the queue (`sentAs`) never ran, and that holds for a
 * server that predates the field. Anything else is a turn record that an older server reported
 * without the field, and then only the fact that the session was deleted is known.
 */
export function deletedSessionWords(
  turn: Pick<ClientTurn, "endedBeforeDelete" | "sentAs">,
): string {
  if (turn.endedBeforeDelete !== undefined) {
    return turn.endedBeforeDelete ? SESSION_DELETED_WORDS.ended : SESSION_DELETED_WORDS.ran;
  }
  return turn.sentAs !== undefined ? SESSION_DELETED_WORDS.neverRan : SESSION_DELETED_WORDS.unknown;
}

/**
 * Whether a read failed because the session is gone: the in-process client throws
 * {@link SessionNotFoundError}, the HTTP client the REST API's 404.
 */
export function isSessionGone(err: unknown): boolean {
  return (
    err instanceof SessionNotFoundError || (err instanceof HttpClientError && err.status === 404)
  );
}

/** Why a prompt that failed on the queue did not run, in words. */
const QUEUE_FAILURES: Readonly<Record<string, string>> = {
  session_deleted_externally:
    "The session was deleted outside kiro-remote (in Kiro) before the prompt ran.",
  session_failed: "The session failed before the prompt ran.",
  not_sent: "The prompt could not be sent to the session.",
  session_busy:
    'The session was busy when the prompt was about to run, and it was sent with whenBusy "reject".',
};

/** A launch's first turn that failed on the queue: the sandbox never started. */
const LAUNCH_FAILURES: Readonly<Record<string, string>> = {
  session_failed: "The session's sandbox could not be started.",
};

export interface TurnTaskStoreDeps {
  client: ToolClient;
  /** The caller of this request; every read runs as them. */
  principal: () => Principal;
  now?: () => number;
  /** The hint on every task (defaults to {@link TASK_POLL_INTERVAL_MS}). */
  pollIntervalMs?: number;
}

/** The task for a turn in the state it is in, without its result (a completed task adds it). */
interface Snapshot {
  task: DetailedTask | (Task & { status: "completed" });
  turn: ClientTurn;
}

export class TurnTaskStore implements TaskStore {
  readonly #client: ToolClient;
  readonly #principal: () => Principal;
  readonly #now: () => number;
  readonly #pollIntervalMs: number;

  constructor(deps: TurnTaskStoreDeps) {
    this.#client = deps.client;
    this.#principal = deps.principal;
    this.#now = deps.now ?? Date.now;
    this.#pollIntervalMs = deps.pollIntervalMs ?? TASK_POLL_INTERVAL_MS;
  }

  /**
   * Make the task for `context.sessionId` / `context.turnId`. The turn must be
   * readable before this resolves (the extension's rule that a `tasks/get` for
   * the returned id succeeds); when it is not, this throws
   * {@link TaskNotDurableError} and the caller answers the tool call without a
   * task. A prompt the call accepted is always readable: its queue row is
   * written before the call answers, whatever its whenBusy (ADR "Keep every
   * prompt the API accepts on the session's prompt queue").
   */
  async create(params: CreateTaskParams): Promise<Task> {
    const sessionId = params.context?.sessionId;
    const turnId = params.context?.turnId;
    if (typeof sessionId !== "string" || typeof turnId !== "string") {
      throw new TaskNotDurableError("a task needs the session id and the turn id");
    }
    const taskId = encodeTaskId({
      sessionId,
      turnId,
      createdAtMs: this.#now(),
      ttlMs: params.ttlMs,
    });
    const ref = decodeTaskId(taskId);
    const snapshot = ref && ref.kind === undefined ? await this.#snapshot(ref) : undefined;
    if (!snapshot) {
      throw new TaskNotDurableError("the turn cannot be read yet, so it cannot back a task");
    }
    // A completed turn is judged by the same rule as in `get`, so a handle never says completed
    // for a task that the next poll holds.
    const task =
      snapshot.task.status === "completed"
        ? await this.#settled(ref as TurnTaskRef, snapshot)
        : snapshot.task;
    return {
      taskId: task.taskId,
      status: task.status,
      ...(task.statusMessage !== undefined ? { statusMessage: task.statusMessage } : {}),
      createdAt: task.createdAt,
      lastUpdatedAt: task.lastUpdatedAt,
      ttlMs: task.ttlMs,
      pollIntervalMs: params.pollIntervalMs ?? this.#pollIntervalMs,
    };
  }

  async get(taskId: string): Promise<DetailedTask | undefined> {
    const ref = this.#resolve(taskId);
    const snapshot = ref ? await this.#snapshot(ref) : undefined;
    if (!ref || !snapshot) {
      return undefined;
    }
    if (snapshot.task.status !== "completed") {
      return snapshot.task as DetailedTask;
    }
    return this.#settled(ref, snapshot);
  }

  /** The task of a turn whose record says completed: held, or completed with its text. */
  async #settled(ref: TurnTaskRef, snapshot: Snapshot): Promise<DetailedTask> {
    // The answer is the turn's final text, from the same code kiro_get_transcript uses.
    let read: Awaited<ReturnType<typeof readTranscript>>;
    try {
      read = await readTranscript(this.#client, this.#principal(), ref.sessionId, {
        untilEnded: ref.turnId,
      });
    } catch (err) {
      if (!isSessionGone(err)) {
        throw err;
      }
      // Deleted between the two reads: the answer went with the session. The record said
      // completed, so the turn had ended.
      return taskForTurn(ref, {
        ...snapshot.turn,
        status: "failed",
        stopReason: "session_deleted",
        endedBeforeDelete: true,
      }) as DetailedTask;
    }
    const { transcript, ended, newestEventAt } = read;
    const readiness = transcriptReadiness({
      ended,
      turnId: ref.turnId,
      turnEndedAt: snapshot.turn.endedAt,
      now: this.#now(),
      newestEventAt,
    });
    if (readiness === "held") {
      // The turn's record has ended, but its ending event is not read: text of the turn may be
      // behind a gap or not returned yet, and a result now could be cut short for good. Not
      // ready; the client polls again. The wait ends 20 seconds after the record ended
      // (TRANSCRIPT_ENDING_WAIT_MS), whatever opens in the log meanwhile or after: completed is final.
      return {
        ...snapshot.task,
        status: "working",
        statusMessage: TRANSCRIPT_HELD_MESSAGE,
      } as DetailedTask;
    }
    const text = transcript.turns.find((t) => t.turnId === ref.turnId)?.text ?? "";
    const unconfirmed = readiness === "unconfirmed";
    return {
      ...snapshot.task,
      status: "completed",
      ...(unconfirmed ? { statusMessage: TRANSCRIPT_UNCONFIRMED_MESSAGE } : {}),
      result: completedResult(ref, text, unconfirmed),
    } as DetailedTask;
  }

  /**
   * Acknowledge an update. A Kiro turn never asks the client for input
   * (`input_required` is not used), so there is no outstanding request an answer
   * could belong to and every key is one the task never issued: the spec says
   * to ignore those, so only the task's existence is checked.
   */
  async update(taskId: string, _inputResponses: InputResponses): Promise<boolean> {
    const ref = this.#resolve(taskId);
    return ref !== undefined && (await this.#snapshot(ref)) !== undefined;
  }

  /**
   * Ask the session to cancel the task's turn: the same call as kiro_cancel_turn.
   * It is cooperative. A cloud session rejects a cancel while its turn runs, and
   * the turn then ends as it would have, so the task reaches `completed` or
   * `failed` on its own. Nothing is sent for a settled turn (the answer is the
   * same), nor for a prompt still waiting on the queue: cancel acts on the
   * session's running turn, which is another turn, and must not stop that one.
   */
  async cancel(taskId: string): Promise<boolean> {
    const ref = this.#resolve(taskId);
    const snapshot = ref ? await this.#snapshot(ref) : undefined;
    if (!ref || !snapshot) {
      return false;
    }
    if (snapshot.turn.status === "running") {
      try {
        await this.#client.cancelTurn(this.#principal(), ref.sessionId);
      } catch (err) {
        // A session that is being deleted refuses the cancel (`session_deleting`), and its running
        // turn is ended by the delete. The cancel is acknowledged as before, and nothing is sent
        // (design 5.3).
        if (!isSessionDeletingRefusal(err)) {
          throw err;
        }
      }
    }
    return true;
  }

  /** The task a string names, unless it is not one of ours or its TTL has passed. */
  #resolve(taskId: string): TurnTaskRef | undefined {
    const ref = decodeTaskId(taskId);
    // Only turn tasks are this store's; another kind is not found here.
    if (!ref || ref.kind !== undefined) {
      return undefined;
    }
    return ref.ttlMs !== null && this.#now() - ref.createdAtMs > ref.ttlMs ? undefined : ref;
  }

  async #snapshot(ref: TurnTaskRef): Promise<Snapshot | undefined> {
    const turn = await this.#client.getTurn(this.#principal(), ref.sessionId, ref.turnId);
    if (!turn) {
      return undefined;
    }
    return { task: taskForTurn(ref, turn), turn };
  }
}

/**
 * The result of a completed task. The answer is in `structuredContent` as well
 * as in the text block: the spec treats the text block as a copy of
 * `structuredContent` for older clients, and hosts such as claude.ai show the
 * model only `structuredContent`. Both read the one `text`, so they cannot drift.
 */
export function completedResult(ref: TurnTaskRef, text: string, incomplete = false) {
  // One string in both places: when the turn's last event was not found it says so itself, for a
  // reader that sees only the text or only the structure.
  const said = incomplete ? `${text}${TRANSCRIPT_INCOMPLETE_NOTE}` : text;
  return {
    resultType: "complete" as const,
    content: [{ type: "text" as const, text: said }],
    structuredContent: {
      sessionId: ref.sessionId,
      turnId: ref.turnId,
      status: "completed" as const,
      text: said,
      ...(incomplete ? { incomplete: true as const } : {}),
    },
  };
}

/** The ISO time of the later of two ISO times. */
function later(a: string, b: string | null): string {
  return b !== null && b > a ? b : a;
}

/** What went wrong with a failed or refused turn, as the task's JSON-RPC error. */
function failureOf(ref: TurnTaskRef, turn: ClientTurn): ErrorV2 {
  const reason = turn.stopReason;
  const known =
    reason === null
      ? undefined
      : reason === "session_deleted"
        ? deletedSessionWords(turn)
        : ((turn.sentAs === "launch" ? LAUNCH_FAILURES[reason] : undefined) ??
          QUEUE_FAILURES[reason]);
  const message =
    known ??
    `The Kiro turn ${turn.status === "refused" ? "was refused" : "failed"}${reason ? `: ${reason}` : ""}.`;
  return {
    code: INTERNAL_ERROR,
    message,
    data: {
      sessionId: ref.sessionId,
      turnId: ref.turnId,
      status: turn.status,
      ...(reason !== null ? { reason } : {}),
    },
  };
}

/**
 * The task a turn is in its current state (the whole mapping, one place):
 * queued and running are working; completed, cancelled and failed are the
 * same; refused is failed. A completed task here has no result yet.
 */
export function taskForTurn(
  ref: TurnTaskRef,
  turn: ClientTurn,
): DetailedTask | (Task & { status: "completed" }) {
  const createdAt = new Date(ref.createdAtMs).toISOString();
  const base = {
    taskId: encodeTaskId(ref),
    createdAt,
    lastUpdatedAt: later(createdAt, turn.endedAt ?? turn.startedAt),
    ttlMs: ref.ttlMs,
  };
  switch (turn.status) {
    case "completed":
      return { ...base, status: "completed" };
    case "cancelled":
      return { ...base, status: "cancelled" };
    case "failed":
    case "refused": {
      const error = failureOf(ref, turn);
      return { ...base, status: "failed", statusMessage: error.message, error };
    }
    default:
      return {
        ...base,
        status: "working",
        statusMessage:
          turn.status !== "queued"
            ? "The turn is running."
            : turn.sentAs === "launch"
              ? "The session's sandbox is starting."
              : "The prompt waits for the turns in front of it.",
      };
  }
}
