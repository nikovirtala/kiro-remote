/**
 * A task that takes 30 seconds, kept in memory. It is what probe_task hands to
 * a client that declared Tasks, so the report can tell whether the host gave
 * the view the handle at once or its result when the task ended.
 */

import type {
  DetailedTaskV2,
  InputResponsesV2,
  TaskV2,
} from "@modelcontextprotocol/ext-tasks/core/v2";
import type { CreateTaskParams, TaskStore } from "../../../packages/mcp/src/tasks/store.ts";

export const TASK_DURATION_MS = 30_000;

interface Entry {
  createdAtMs: number;
  ttlMs: number | null;
}

export class ProbeTaskStore implements TaskStore {
  readonly #tasks = new Map<string, Entry>();
  readonly #now: () => number;
  readonly #durationMs: number;
  #next = 0;

  constructor(options: { now?: () => number; durationMs?: number } = {}) {
    this.#now = options.now ?? Date.now;
    this.#durationMs = options.durationMs ?? TASK_DURATION_MS;
  }

  async create(params: CreateTaskParams): Promise<TaskV2> {
    const taskId = `probe-${this.#now().toString(36)}-${++this.#next}`;
    this.#tasks.set(taskId, { createdAtMs: this.#now(), ttlMs: params.ttlMs });
    const { result: _result, ...handle } = this.#snapshot(
      taskId,
      this.#tasks.get(taskId) as Entry,
    ) as DetailedTaskV2 & { result?: unknown };
    return { ...handle, pollIntervalMs: params.pollIntervalMs ?? 2_000 } as TaskV2;
  }

  async get(taskId: string): Promise<DetailedTaskV2 | undefined> {
    const entry = this.#tasks.get(taskId);
    if (!entry || (entry.ttlMs !== null && this.#now() - entry.createdAtMs > entry.ttlMs)) {
      return undefined;
    }
    return this.#snapshot(taskId, entry);
  }

  async update(taskId: string, _inputResponses: InputResponsesV2): Promise<boolean> {
    return (await this.get(taskId)) !== undefined;
  }

  async cancel(taskId: string): Promise<boolean> {
    return (await this.get(taskId)) !== undefined;
  }

  #snapshot(taskId: string, entry: Entry): DetailedTaskV2 {
    const createdAt = new Date(entry.createdAtMs).toISOString();
    const base = { taskId, createdAt, lastUpdatedAt: createdAt, ttlMs: entry.ttlMs };
    if (this.#now() - entry.createdAtMs < this.#durationMs) {
      return {
        ...base,
        status: "working",
        statusMessage: "The probe task takes 30 seconds.",
      } as DetailedTaskV2;
    }
    const structuredContent = { way: "task" as const };
    return {
      ...base,
      status: "completed",
      result: {
        resultType: "complete",
        content: [{ type: "text", text: JSON.stringify(structuredContent) }],
        structuredContent,
      },
    } as DetailedTaskV2;
  }
}
