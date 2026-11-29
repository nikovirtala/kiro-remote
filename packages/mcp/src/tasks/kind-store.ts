/**
 * The task store the extension uses: one dispatcher over a table of stores,
 * one per kind of task (task-id.ts). A kind with no store yet answers like an
 * unknown id ("Task not found"), so an id of that kind reveals nothing. Adding
 * a kind is one more entry in the table (extensions.ts), not a branch here.
 */

import type {
  DetailedTaskV2,
  InputResponsesV2,
  TaskV2,
} from "@modelcontextprotocol/ext-tasks/core/v2";
import { type CreateTaskParams, TaskNotDurableError, type TaskStore } from "./store.ts";
import { decodeTaskId, kindOf, type TaskKind } from "./task-id.ts";

/** The kind a create asks for: `context.kind`, or a turn when it names none. */
export function kindOfContext(context: Record<string, unknown> | undefined): TaskKind | undefined {
  const kind = context?.kind;
  if (kind === undefined) {
    return "turn";
  }
  return kind === "turn" || kind === "delete" || kind === "wait" ? kind : undefined;
}

export class KindTaskStore implements TaskStore {
  readonly #stores: Partial<Record<TaskKind, TaskStore>>;

  constructor(stores: Partial<Record<TaskKind, TaskStore>>) {
    this.#stores = stores;
  }

  /** Create through the kind's store; a kind without one cannot back a task. */
  async create(params: CreateTaskParams): Promise<TaskV2> {
    const kind = kindOfContext(params.context);
    const store = kind ? this.#stores[kind] : undefined;
    if (!store) {
      throw new TaskNotDurableError(
        `no store serves tasks of kind ${String(params.context?.kind)}`,
      );
    }
    return store.create(params);
  }

  async get(taskId: string): Promise<DetailedTaskV2 | undefined> {
    return this.#storeFor(taskId)?.get(taskId);
  }

  async update(taskId: string, inputResponses: InputResponsesV2): Promise<boolean> {
    return (await this.#storeFor(taskId)?.update(taskId, inputResponses)) ?? false;
  }

  async cancel(taskId: string): Promise<boolean> {
    return (await this.#storeFor(taskId)?.cancel(taskId)) ?? false;
  }

  /** The store for the kind a task id names, or undefined for a malformed id or a kind no store serves. */
  #storeFor(taskId: string): TaskStore | undefined {
    const ref = decodeTaskId(taskId);
    return ref ? this.#stores[kindOf(ref)] : undefined;
  }
}
