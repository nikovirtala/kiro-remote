/**
 * `TasksExtension`: the server side of the MCP Tasks extension
 * (`io.modelcontextprotocol/tasks`, SEP-2663) for this server. The wire is the
 * SDK's `TasksExtension` (`@modelcontextprotocol/server/ext/tasks`): the
 * capability, the per-request check that the client declared the extension
 * (-32021), `tasks/get`, `tasks/update` and `tasks/cancel` (2026-07-28 only),
 * and the task handle as a `tools/call` result. What a task is lives behind
 * the {@link TaskStore} (kind-store.ts and the stores it routes to), because
 * the SDK's own store keeps tasks in the process and the API function keeps
 * none.
 *
 * This class is a {@link ServerExtension} that sets the SDK's extension up and
 * adds what is this server's:
 *  - A `tools/call` middleware: when a task tool ({@link TASK_TOOLS}) succeeded
 *    for a client that declared the extension, the result becomes a task handle.
 *    The tool has already acted (the prompt is sent), so a task that cannot be
 *    made never turns that into an error: the plain result is returned and the
 *    model drives kiro_wait_for_events as it does without Tasks.
 *  - The retention and polling hint of the task's kind ({@link TASK_KIND_DEFAULTS}).
 *  - Store reads as the caller: a caller without `sessions:read` gets the OAuth
 *    insufficient_scope error a tool call gives, before any record is looked at.
 */
import {
  PROTOCOL_VERSION_META_KEY,
  ProtocolError,
  ProtocolErrorCode,
  type ServerContext,
  type ServerExtension,
  type ServerExtensionContext,
} from "@modelcontextprotocol/server";
import {
  type CreateTaskOptions as SdkCreateTaskOptions,
  TasksExtension as SdkTasksExtension,
  declaresTasksExtension as sdkDeclaresTasksExtension,
  TASKS_EXTENSION_ID,
  type TaskToolResult,
} from "@modelcontextprotocol/server/ext/tasks";
import { ForbiddenError } from "@nikovirtala/kiro-remote-core";
import { InsufficientScopeError } from "../errors.ts";
import { type Logger, silentLogger } from "../logger.ts";
import { TASK_KIND_DEFAULTS } from "./constants.ts";
import { kindOfContext } from "./kind-store.ts";
import { type CreateTaskParams, TaskNotDurableError, type TaskStore } from "./store.ts";

export { TASKS_EXTENSION_ID };

/** The first protocol revision with the per-request envelope; the extension is served from it on. */
const FIRST_MODERN_REVISION = "2026-07-28";
/**
 * Whether this is a 2026-07-28 request. The `_meta` of a 2025-era request is
 * lifted into `ctx.mcpReq.envelope` too, whatever it holds, so the envelope's
 * presence is not the test (the SDK's is): its protocol version is.
 */
function isModernRequest(ctx: ServerContext): boolean {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  const version = envelope?.[PROTOCOL_VERSION_META_KEY];
  // Revisions are dates, so they compare as strings.
  return (
    typeof version === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(version) &&
    version >= FIRST_MODERN_REVISION
  );
}
/** Whether this request declared the tasks extension in its per-request client capabilities (2026-07-28 only). */
export function declaresTasksExtension(ctx: ServerContext): boolean {
  return isModernRequest(ctx) && sdkDeclaresTasksExtension(ctx);
}
/**
 * What a successful tool call started, as the task store's create context: a turn (the session
 * and the id the turn runs under; no `kind`, a turn is the default) or a session's deletion.
 */
export type StartedWork =
  | { sessionId: string; turnId: string }
  | { kind: "delete"; sessionId: string }
  | { kind: "wait"; sessionId: string; pr: string; since: string };

/**
 * Reads what a tool call started from the call and its result, or `undefined` when it names
 * nothing (then the call answers without a task).
 */
export type StartedWorkReader = (
  args: Record<string, unknown>,
  structured: Record<string, unknown> | undefined,
) => StartedWork | undefined;

const turnOf = (sessionId: unknown, turnId: unknown): StartedWork | undefined =>
  typeof sessionId === "string" && typeof turnId === "string" ? { sessionId, turnId } : undefined;

/**
 * The tools whose call starts work a task can follow, each with how to read what it started. A
 * tool that is not here never answers with a task.
 */
export const TASK_TOOLS: ReadonlyMap<string, StartedWorkReader> = new Map<
  string,
  StartedWorkReader
>([
  // { turn: { id } }, for the session the call named.
  [
    "kiro_send_prompt",
    (args, structured) =>
      turnOf(args.sessionId, (structured?.turn as { id?: unknown } | undefined)?.id),
  ],
  // { sessionId, turnId }: the new session and its first turn.
  ["kiro_launch_session", (_args, structured) => turnOf(structured?.sessionId, structured?.turnId)],
  // The session the call named, until it is deleted.
  [
    "kiro_delete_session",
    (args) =>
      typeof args.sessionId === "string"
        ? { kind: "delete", sessionId: args.sessionId }
        : undefined,
  ],
  // { sessionId, wait: { pr, createdAt } }: the wait, from its registration to its wake turn's end.
  [
    "kiro_wait_for_pull_request",
    (_args, structured) => {
      const wait = structured?.wait as { pr?: unknown; createdAt?: unknown } | undefined;
      return typeof structured?.sessionId === "string" &&
        typeof wait?.pr === "string" &&
        typeof wait.createdAt === "string"
        ? { kind: "wait", sessionId: structured.sessionId, pr: wait.pr, since: wait.createdAt }
        : undefined;
    },
  ],
]);

export interface TasksExtensionOptions {
  /** Retention for `create`, ms, for every kind; `null` = unlimited. Default: the kind's ({@link TASK_KIND_DEFAULTS}). */
  defaultTtlMs?: number | null;
  /** Polling hint for `create`, ms, for every kind. Default: the kind's ({@link TASK_KIND_DEFAULTS}). */
  defaultPollIntervalMs?: number;
  logger?: Logger;
}
/** What a tool passes to {@link TasksExtension.create}. */
export type CreateTaskOptions = Partial<CreateTaskParams>;
/** Runs a store call as the caller: a forbidden read is the insufficient_scope error of a tool call. */
async function asCaller<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    if (err instanceof ForbiddenError) {
      throw new InsufficientScopeError(err.neededScope);
    }
    throw err;
  }
}
/** The store the SDK's extension reads through: ours, with every call run as the caller. */
function asCallerStore(store: TaskStore): TaskStore {
  return {
    create: (params) => asCaller(() => store.create(params)),
    get: (taskId, access) => asCaller(() => store.get(taskId, access)),
    update: (taskId, inputResponses, access) =>
      asCaller(() => store.update(taskId, inputResponses, access)),
    cancel: (taskId, access) => asCaller(() => store.cancel(taskId, access)),
  };
}
export class TasksExtension implements ServerExtension {
  readonly id = TASKS_EXTENSION_ID;
  readonly store: TaskStore;
  readonly #sdk: SdkTasksExtension;
  readonly #defaultTtlMs: number | null | undefined;
  readonly #defaultPollIntervalMs: number | undefined;
  readonly #logger: Logger;
  constructor(store: TaskStore, options: TasksExtensionOptions = {}) {
    this.store = store;
    this.#sdk = new SdkTasksExtension(asCallerStore(store));
    this.#defaultTtlMs = options.defaultTtlMs;
    this.#defaultPollIntervalMs = options.defaultPollIntervalMs;
    this.#logger = options.logger ?? silentLogger;
  }
  /**
   * Create the task for the current `tools/call` and return the handle the tool
   * answers with. Refuses with -32021 when the request did not declare the
   * extension. The store creates the task durably before this resolves.
   */
  create(ctx: ServerContext, options: CreateTaskOptions = {}): Promise<TaskToolResult> {
    // The kind's own retention and polling, unless the call or the options set them.
    const kind = TASK_KIND_DEFAULTS[kindOfContext(options.context) ?? "turn"];
    const ttlMs =
      options.ttlMs !== undefined
        ? options.ttlMs
        : this.#defaultTtlMs !== undefined
          ? this.#defaultTtlMs
          : kind.ttlMs;
    const sdkOptions: SdkCreateTaskOptions = {
      ttlMs,
      pollIntervalMs: options.pollIntervalMs ?? this.#defaultPollIntervalMs ?? kind.pollIntervalMs,
      ...(options.context !== undefined ? { context: options.context } : {}),
    };
    return this.#sdk.create(ctx, sdkOptions);
  }
  /** Register `tasks/*` and advertise the capability (the SDK's), then the `tools/call` middleware. */
  setup(ctx: ServerExtensionContext): void {
    this.#sdk.setup(ctx);
    // The methods exist on 2026-07-28 only; on 2025-11-25 they are other, core methods.
    for (const method of ["tasks/get", "tasks/update", "tasks/cancel"]) {
      ctx.use(method, (request, requestCtx, next) => {
        if (!isModernRequest(requestCtx)) {
          throw new ProtocolError(ProtocolErrorCode.MethodNotFound, "Method not found");
        }
        return next(request, requestCtx);
      });
    }
    ctx.use("tools/call", async (request, requestCtx, next) => {
      const result = await next(request, requestCtx);
      const name = request.params?.name;
      const read = typeof name === "string" ? TASK_TOOLS.get(name) : undefined;
      const outcome = result as { isError?: boolean; structuredContent?: unknown };
      if (!read || outcome.isError || !declaresTasksExtension(requestCtx)) {
        return result;
      }
      const args = (request.params?.arguments ?? {}) as Record<string, unknown>;
      const started = read(args, outcome.structuredContent as Record<string, unknown> | undefined);
      if (!started) {
        return result;
      }
      try {
        const handle = await this.create(requestCtx, { context: { ...started } });
        // A tool result carries `content`; the handle has none to give.
        return { ...handle, content: handle.content ?? [] };
      } catch (err) {
        this.#logger.info("task not created, answering the tool call without one", {
          tool: String(name),
          durable: !(err instanceof TaskNotDurableError),
          message: err instanceof Error ? err.message : String(err),
        });
        return result;
      }
    });
  }
}
