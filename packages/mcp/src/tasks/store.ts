/**
 * The store interface of the Tasks extension: what the `tasks/*` request
 * handlers and {@link TasksExtension.create} call. It is the SDK's TaskStore
 * (`@modelcontextprotocol/server/ext/tasks`), so the SDK's extension takes it
 * as it is.
 *
 * What differs is where the state lives: the SDK's InMemoryTaskStore keeps
 * tasks in the process, ours ({@link TurnTaskStore}) keeps none and reads the
 * Kiro turn the task stands for.
 */

export type {
  CreateTaskParams,
  TaskAccess,
  TaskStore,
} from "@modelcontextprotocol/server/ext/tasks";
/** Thrown by `create` when the record the task stands for cannot be read back yet. */
export class TaskNotDurableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TaskNotDurableError";
  }
}
