/**
 * {@link TaskStore} for the `delete` kind (task-id.ts): a task that follows the deletion of a
 * session, from kiro_delete_session until the bridge has deleted it, so the caller knows when the
 * session's cloud-session slot is free.
 *
 * Like the turn store it keeps no state: every read is the caller's own read of the session's
 * status, deleted included (`getSessionState`), so a session that is missing or another user's is
 * "Task not found" like any unknown id. A tool's delete does not wait for a turn: the session is
 * marked as being deleted when the tool answers, and the running turn is ended within about a
 * minute. The task is working until the session reads deleted, and then completed.
 *
 * A delete that Kiro does not confirm is tried again by the bridge for 24 hours (ADR 25z69sk5), and
 * the task stays working with the same words all that time: the caller did nothing wrong and has
 * nothing to do. It completes when the session reads `deleted`. When that is `unconfirmed`, Kiro
 * never said that the session is gone, so the task completes with `unconfirmed: true` and a
 * message that sends the person to Kiro Web. A task is read for as long as `DELETE_TASK_TTL_MS`.
 */

import type {
  DetailedTaskV2,
  InputResponsesV2,
  TaskV2,
} from "@modelcontextprotocol/ext-tasks/core/v2";
import type { ClientSessionState } from "@nikovirtala/kiro-remote-api";
import type { Principal } from "@nikovirtala/kiro-remote-core";
import type { ToolClient } from "../client.ts";
import { TASK_KIND_DEFAULTS } from "./constants.ts";
import { type CreateTaskParams, TaskNotDurableError, type TaskStore } from "./store.ts";
import { type DeleteTaskRef, decodeTaskId, encodeTaskId } from "./task-id.ts";

export interface DeleteTaskStoreDeps {
  client: Pick<ToolClient, "getSessionState">;
  /** The caller of this request; every read runs as them. */
  principal: () => Principal;
  now?: () => number;
}

/** What a delete task says while the session is not deleted yet: the mark is written when the tool answers. */
export const DELETING_MESSAGE = "The session is being deleted.";

/** What a delete task says when its session was closed without Kiro's confirmation. */
export const DELETE_UNCONFIRMED_MESSAGE =
  "The session is deleted here, but Kiro did not confirm it. It may still exist: look for it in Kiro Web.";

/** The later of two ISO times, so a task never says it changed before it was created. */
const later = (a: string, b: string): string => (b > a ? b : a);

export class DeleteTaskStore implements TaskStore {
  readonly #client: DeleteTaskStoreDeps["client"];
  readonly #principal: () => Principal;
  readonly #now: () => number;

  constructor(deps: DeleteTaskStoreDeps) {
    this.#client = deps.client;
    this.#principal = deps.principal;
    this.#now = deps.now ?? Date.now;
  }

  /** Make the task for `context.sessionId`. The session must be readable; one already deleted is a completed task at once. */
  async create(params: CreateTaskParams): Promise<TaskV2> {
    const sessionId = params.context?.sessionId;
    if (typeof sessionId !== "string") {
      throw new TaskNotDurableError("a delete task needs the session id");
    }
    const ref = decodeTaskId(
      encodeTaskId({ kind: "delete", sessionId, createdAtMs: this.#now(), ttlMs: params.ttlMs }),
    );
    const task = ref?.kind === "delete" ? await this.#snapshot(ref) : undefined;
    if (!task) {
      throw new TaskNotDurableError("the session cannot be read, so its delete cannot back a task");
    }
    const { result: _result, ...handle } = task as DetailedTaskV2 & { result?: unknown };
    return {
      ...handle,
      pollIntervalMs: params.pollIntervalMs ?? TASK_KIND_DEFAULTS.delete.pollIntervalMs,
    } as TaskV2;
  }

  async get(taskId: string): Promise<DetailedTaskV2 | undefined> {
    const ref = this.#resolve(taskId);
    return ref ? this.#snapshot(ref) : undefined;
  }

  /** Acknowledge an update: a delete never asks for input, so only the task's existence is checked. */
  async update(taskId: string, _inputResponses: InputResponsesV2): Promise<boolean> {
    return (await this.get(taskId)) !== undefined;
  }

  /**
   * Acknowledge a cancel and change nothing: a delete that is accepted cannot be taken back, so the
   * task still completes when the session is deleted.
   */
  async cancel(taskId: string): Promise<boolean> {
    return (await this.get(taskId)) !== undefined;
  }

  /** The delete task a string names, unless it is another kind, not one of ours, or past its TTL. */
  #resolve(taskId: string): DeleteTaskRef | undefined {
    const ref = decodeTaskId(taskId);
    if (ref?.kind !== "delete") {
      return undefined;
    }
    return ref.ttlMs !== null && this.#now() - ref.createdAtMs > ref.ttlMs ? undefined : ref;
  }

  async #snapshot(ref: DeleteTaskRef): Promise<DetailedTaskV2 | undefined> {
    const state = await this.#client.getSessionState(this.#principal(), ref.sessionId);
    return state ? taskForDelete(ref, state) : undefined;
  }
}

/** The task a session's deletion is in, given the session's state (the whole mapping, one place). */
export function taskForDelete(ref: DeleteTaskRef, state: ClientSessionState): DetailedTaskV2 {
  const createdAt = new Date(ref.createdAtMs).toISOString();
  const base = {
    taskId: encodeTaskId(ref),
    createdAt,
    lastUpdatedAt: later(createdAt, state.updatedAt),
    ttlMs: ref.ttlMs,
  };
  if (state.status !== "deleted") {
    return {
      ...base,
      status: "working",
      statusMessage: DELETING_MESSAGE,
    } as DetailedTaskV2;
  }
  const unconfirmed = state.deletedReason === "unconfirmed";
  const structuredContent = {
    sessionId: ref.sessionId,
    status: "deleted" as const,
    ...(unconfirmed ? { unconfirmed: true as const } : {}),
  };
  return {
    ...base,
    status: "completed",
    ...(unconfirmed ? { statusMessage: DELETE_UNCONFIRMED_MESSAGE } : {}),
    result: {
      resultType: "complete",
      // A tool result's text block is the JSON of its structuredContent.
      content: [{ type: "text", text: JSON.stringify(structuredContent) }],
      structuredContent,
    },
  } as DetailedTaskV2;
}
