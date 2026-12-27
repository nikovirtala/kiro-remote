/**
 * Offline fakes for the harness unit tests: a discovery fetch, and a fake
 * kiro-remote backend that serves both an MCP session and a REST client over
 * the same in-memory sessions. Nothing here touches the network or a browser.
 */
import type {
  ClientEvent,
  ClientSession,
  ClientTurn,
  KiroRemoteClient,
} from "@nikovirtala/kiro-remote-api";
import { HttpClientError, TOOL_NAMES } from "@nikovirtala/kiro-remote-mcp";
import type { McpSession, ToolCallResult } from "./mcp-client.ts";
import { type HarnessDeps, LONG_COMMAND_SECONDS } from "./steps.ts";
import type { TasksCall, TasksOutcome, TasksSession } from "./tasks-client.ts";
import type { ViewSession } from "./view-client.ts";

export const FAKE_TOKEN = "eyJhbGciOiJub25lIn0.eyJzdWIiOiJ1MSJ9.fake-signature";

export interface DiscoveryOverrides {
  /** The WWW-Authenticate value on the 401; null drops the header. */
  challenge?: string | null;
  /** Fields merged into the protected-resource metadata. */
  prm?: Record<string, unknown>;
  /** Fields merged into the authorization-server metadata. */
  as?: Record<string, unknown>;
  /** Status of the unauthenticated POST /mcp. */
  mcpStatus?: number;
}

/** A fetch that answers the three discovery requests like the deployed facade. */
export function discoveryFetch(base: string, over: DiscoveryOverrides = {}): typeof fetch {
  const prmUrl = `${base}/.well-known/oauth-protected-resource/mcp`;
  const json = (body: unknown) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = init?.method ?? "GET";
    if (url === `${base}/mcp` && method === "POST") {
      const challenge =
        over.challenge === undefined ? `Bearer resource_metadata="${prmUrl}"` : over.challenge;
      return new Response(null, {
        status: over.mcpStatus ?? 401,
        headers: challenge === null ? {} : { "www-authenticate": challenge },
      });
    }
    if (url === prmUrl) {
      return json({
        resource: `${base}/mcp`,
        authorization_servers: [base],
        scopes_supported: ["sessions:read", "sessions:write", "sessions:delete"],
        bearer_methods_supported: ["header"],
        ...over.prm,
      });
    }
    if (url === `${base}/.well-known/oauth-authorization-server`) {
      return json({
        issuer: base,
        authorization_endpoint: `${base}/oauth/authorize`,
        token_endpoint: `${base}/oauth/token`,
        registration_endpoint: `${base}/oauth/register`,
        code_challenge_methods_supported: ["S256"],
        ...over.as,
      });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

export interface FakeKiroOptions {
  /** What the session view's client sees: a server that does not offer the view, lists the page, or serves another page. */
  view?: { noViewTools?: boolean; listsPage?: boolean; page?: string };
  /** The launch turn ends in turn.failed instead of a message. */
  failLaunchTurn?: boolean;
  /** tools/list omits one tool. */
  wrongToolList?: boolean;
  /** A deleted session stays readable as `deleting` forever. */
  deleteNeverConfirms?: boolean;
  /** Launching a session throws. */
  launchThrows?: boolean;
  /** The Tasks client gets an ordinary result, never a task. */
  noTasks?: boolean;
  /** A task's result text is not what kiro_get_transcript gives. */
  taskTextDiffers?: boolean;
  /** The task's structuredContent.text is not what kiro_get_transcript gives (the text block is). */
  structuredTextDiffers?: boolean;
  /** The task ends failed. */
  taskFails?: boolean;
  /** The ordinary kiro_send_prompt answers with a task although no extension was declared. */
  plainReturnsTask?: boolean;
  /** A steer sent while a turn is still to run is accepted (the session is not busy until the turn starts). */
  secondSteerAccepted?: boolean;
  /** The Tasks client gets an ordinary result for kiro_delete_session, never a task. */
  deleteNoTask?: boolean;
  /** The delete task never completes (its settle times out). */
  deleteNeverCompletes?: boolean;
  /** A delete of a session with a running long command waits for the command to end, as it did before the mark. */
  deleteWaitsForTurn?: boolean;
  /** A delete of a session with a running long command lets the turn complete, then deletes. */
  turnCompletesOnDelete?: boolean;
  /** A session with a running long command accepts a prompt after a delete was accepted. */
  acceptsPromptWhileDeleting?: boolean;
  /** A session with a running long command never says `deleting: true`. */
  hidesDeleting?: boolean;
}

/** How long after the delete the fake's worker ends a running turn and Kiro confirms. */
const FAKE_DELETE_MS = 3000;

interface ScriptStep {
  add: Array<Pick<ClientEvent, "type" | "turnId" | "payload">>;
  status: string;
}

interface FakeSession {
  row: ClientSession;
  log: ClientEvent[];
  script: ScriptStep[];
  deleted: boolean;
  /** A turn that runs one long command (the step that deletes during a turn), until a delete ends it. */
  long?: { turnId: string; commandStartedAt?: number; deleteRequestedAt?: number };
}

/** A refusal with a stable reason, as a 409 body carries it. */
class FakeRefusal extends Error {
  readonly reason: string;
  constructor(reason: string, message: string) {
    super(message);
    this.reason = reason;
  }
}

const MARKER = /KIRO_E2E_\w+/;

/** An in-memory backend behind both a fake McpSession and a fake KiroRemoteClient. */
export class FakeKiro {
  readonly sessions = new Map<string, FakeSession>();
  readonly calls: string[] = [];
  private seq = 0;
  private readonly opts: FakeKiroOptions;
  /** The harness's clock in ms; `fakeDeps` points it at the fake clock. */
  now: () => number = () => 0;

  constructor(opts: FakeKiroOptions = {}) {
    this.opts = opts;
  }

  /** Sessions created and not deleted. */
  liveSessions(): string[] {
    return [...this.sessions.values()].filter((s) => !s.deleted).map((s) => s.row.id);
  }

  private find(id: string): FakeSession {
    const s = this.sessions.get(id);
    if (s) {
      this.advanceDelete(s);
    }
    if (!s || (s.deleted && !this.opts.deleteNeverConfirms)) {
      throw new Error(`session not found: ${id}`);
    }
    return s;
  }

  private append(s: FakeSession, e: Pick<ClientEvent, "type" | "turnId" | "payload">): void {
    this.seq++;
    s.log.push({
      seq: this.seq,
      sessionId: s.row.id,
      turnId: e.turnId,
      type: e.type,
      rawType: e.type,
      replay: false,
      ts: new Date(0).toISOString(),
      payload: e.payload,
    });
  }

  /** What time did to a session with a long command and a delete: the worker's end of the turn, then Kiro's confirmation. */
  private advanceDelete(s: FakeSession): void {
    const long = s.long;
    if (
      !long ||
      long.deleteRequestedAt === undefined ||
      s.deleted ||
      this.opts.deleteNeverConfirms
    ) {
      return;
    }
    const now = this.now();
    if (this.opts.deleteWaitsForTurn) {
      const endsAt =
        (long.commandStartedAt ?? long.deleteRequestedAt) + LONG_COMMAND_SECONDS * 1000;
      if (now < endsAt) {
        return;
      }
      this.append(s, { type: "turn.completed", turnId: long.turnId, payload: {} });
    } else {
      if (now < long.deleteRequestedAt + FAKE_DELETE_MS) {
        return;
      }
      this.append(
        s,
        this.opts.turnCompletesOnDelete
          ? { type: "turn.completed", turnId: long.turnId, payload: {} }
          : {
              type: "turn.failed",
              turnId: long.turnId,
              payload: { failureReason: "error", payload: { error: "session_deleted" } },
            },
      );
    }
    s.deleted = true;
    s.row.status = "deleted";
    delete s.row.deleting;
  }

  private scriptTurn(s: FakeSession, turnId: string, prompt: string, launch: boolean): void {
    const marker = MARKER.exec(prompt)?.[0] ?? "";
    if (launch && marker.endsWith("_REST_DELETE_TURN")) {
      // The sandbox starts, then the command runs; nothing ends the turn but a delete.
      s.long = { turnId };
      s.script.push(
        { add: [], status: "running" },
        {
          add: [{ type: "tool.call", turnId, payload: { title: `sleep ${LONG_COMMAND_SECONDS}` } }],
          status: "running",
        },
      );
      s.row.status = "running";
      return;
    }
    const middle: ScriptStep =
      launch && this.opts.failLaunchTurn
        ? {
            add: [
              {
                type: "turn.failed",
                turnId,
                payload: { failureReason: "error", payload: { error: "sandbox crashed" } },
              },
            ],
            status: "idle",
          }
        : {
            add: [
              {
                type: "message.chunk",
                turnId,
                payload: { type: "message.chunk", content: { type: "text", text: marker } },
              },
            ],
            status: "running",
          };
    s.script.push({ add: [], status: "running" }, middle, {
      add: [{ type: "turn.completed", turnId, payload: {} }],
      status: "idle",
    });
    s.row.status = "running";
  }

  launch(args: { prompt: string; repos: string[]; title?: string }) {
    if (this.opts.launchThrows) {
      throw new Error("launch rejected");
    }
    const id = `ses-${this.sessions.size + 1}`;
    const turnId = `turn-${id}-1`;
    const now = new Date(0).toISOString();
    const s: FakeSession = {
      row: {
        id,
        kiroSessionId: null,
        title: args.title ?? null,
        repos: args.repos,
        mode: null,
        model: null,
        effort: null,
        status: "provisioning",
        activeTurnId: turnId,
        eventSeq: 0,
        createdAt: now,
        updatedAt: now,
      },
      log: [],
      script: [],
      deleted: false,
    };
    this.sessions.set(id, s);
    this.scriptTurn(s, turnId, args.prompt, true);
    return { sessionId: id, turnId };
  }

  createTurn(id: string, prompt: string): ClientTurn {
    const s = this.find(id);
    if (s.long?.deleteRequestedAt !== undefined && !this.opts.acceptsPromptWhileDeleting) {
      throw new FakeRefusal(
        "session_deleting",
        `session_deleting: session ${id} is being deleted, so nothing else can change it`,
      );
    }
    if (s.row.status !== "idle" && !s.long) {
      throw new Error("session busy");
    }
    const turnId = `turn-${id}-${s.log.length + 2}`;
    this.scriptTurn(s, turnId, prompt, false);
    return {
      id: turnId,
      sessionId: id,
      status: "running",
      stopReason: null,
      startedAt: null,
      endedAt: null,
    };
  }

  read(id: string, after: number) {
    const s = this.find(id);
    const step = s.script.shift();
    if (step) {
      for (const e of step.add) {
        this.append(s, e);
        if (s.long && e.type === "tool.call") {
          s.long.commandStartedAt = this.now();
        }
      }
      s.row.status = step.status;
    }
    const events = s.log.filter((e) => e.seq > after);
    const turnStatus = s.deleted ? null : s.row.status;
    return {
      events,
      nextCursor: events.at(-1)?.seq ?? after,
      turnStatus,
      ...(s.row.deleting ? { deleting: true as const } : {}),
    };
  }

  /** A turn row; a deleted session's turn is read too, as the real route does for its owner. */
  turn(id: string, turnId: string): ClientTurn | null {
    const s = this.sessions.get(id);
    if (!s) {
      return null;
    }
    this.advanceDelete(s);
    const base = { id: turnId, sessionId: id, startedAt: null, endedAt: null };
    if (!s.deleted) {
      return { ...base, status: "running", stopReason: null };
    }
    const completed = s.log.some((e) => e.turnId === turnId && e.type === "turn.completed");
    return {
      ...base,
      status: "failed",
      stopReason: "session_deleted",
      endedBeforeDelete: completed,
    };
  }

  transcript(id: string) {
    const s = this.find(id);
    const byTurn = new Map<string | null, string>();
    for (const e of s.log) {
      if (e.type === "message.chunk") {
        const text = (e.payload as { content: { text: string } }).content.text;
        byTurn.set(e.turnId, (byTurn.get(e.turnId) ?? "") + text);
      }
    }
    return { sessionId: id, turns: [...byTurn].map(([turnId, text]) => ({ turnId, text })) };
  }

  remove(id: string): void {
    const s = this.find(id);
    if (s.long) {
      // Answers at once; the mark shows, the turn goes on until the worker ends it.
      s.long.deleteRequestedAt ??= this.now();
      if (!this.opts.hidesDeleting) {
        s.row.deleting = true;
      }
      return;
    }
    s.deleted = true;
    s.row.status = "deleting";
  }

  /** A fake MCP session over this backend (the tools the harness uses). */
  mcp(): McpSession {
    const tools: Record<string, (a: Record<string, unknown>) => Record<string, unknown>> = {
      kiro_capabilities: () => ({
        capabilities: {},
        kiroCliVersion: "3.1.0",
        activeSessionCount: 0,
        server: { github: { enabled: false, autoCloseOnMerge: "off" } },
      }),
      kiro_list_models: () => ({ models: ["auto"], source: null }),
      kiro_launch_session: (a) =>
        this.launch(a as { prompt: string; repos: string[]; title?: string }),
      kiro_get_session: (a) => ({ session: this.find(String(a.sessionId)).row }),
      kiro_list_sessions: () => ({
        sessions: [...this.sessions.values()].filter((s) => !s.deleted).map((s) => s.row),
      }),
      kiro_wait_for_events: (a) => ({
        ...this.read(String(a.sessionId), Number(a.after)),
        text: "",
        pendingPermissionCount: 0,
        eventsTruncated: false,
      }),
      kiro_get_transcript: (a) => this.transcript(String(a.sessionId)),
      kiro_send_prompt: (a) => {
        const s = this.find(String(a.sessionId));
        if (s.row.status !== "idle" && (a.whenBusy ?? "steer") === "steer") {
          if (this.opts.secondSteerAccepted) {
            return {
              turn: { id: "turn-accepted-while-busy", sessionId: s.row.id, status: "running" },
            };
          }
          throw new Error("steer_unsupported: a turn is running");
        }
        const turn = this.createTurn(String(a.sessionId), String(a.prompt));
        return this.opts.plainReturnsTask ? { turn, taskId: `task-${turn.id}` } : { turn };
      },
      kiro_delete_session: (a) => {
        this.remove(String(a.sessionId));
        return { sessionId: a.sessionId, status: "deleting" };
      },
    };
    return {
      listToolNames: async () => {
        this.calls.push("mcp:tools/list");
        return this.opts.wrongToolList ? TOOL_NAMES.slice(1) : [...TOOL_NAMES];
      },
      callTool: async (name, args): Promise<ToolCallResult> => {
        this.calls.push(`mcp:${name}`);
        const tool = tools[name];
        if (!tool) {
          return { isError: true, structured: undefined, text: `unknown tool: ${name}` };
        }
        try {
          const structured = tool(args);
          return { isError: false, structured, text: JSON.stringify(structured) };
        } catch (err) {
          return { isError: true, structured: undefined, text: (err as Error).message };
        }
      },
      close: async () => {},
    };
  }

  /**
   * A fake Tasks client over this backend. `kiro_send_prompt` starts a turn and
   * answers with a task that settles once the turn's script has run out; other
   * tools are not used through it.
   */
  view(): ViewSession {
    const view = this.opts.view ?? {};
    const page = view.page ?? "<!doctype html><html><body>sessions</body></html>";
    return {
      toolNames: async (declares) =>
        declares && !view.noViewTools
          ? [...TOOL_NAMES, "kiro_show_sessions", "kiro_view_activity"]
          : [...TOOL_NAMES],
      resourceUris: async () => [
        "skill://kiro-remote-sessions/SKILL.md",
        ...(view.listsPage ? ["ui://kiro-remote/sessions.html"] : []),
      ],
      readResource: async (uri) => ({ uri, mimeType: "text/html;profile=mcp-app", text: page }),
      callTool: async () => ({ isError: true, text: "session not found: x" }),
    };
  }

  tasks(): TasksSession {
    /** A task for `turnId` that settles once the session's script has run out. */
    const taskFor = (sessionId: string, turnId: string): TasksCall => ({
      kind: "task",
      taskId: `task-${turnId}`,
      settle: async (): Promise<TasksOutcome> => {
        const s = this.find(sessionId);
        while (s.script.length > 0) {
          this.read(sessionId, 0);
        }
        if (this.opts.taskFails) {
          return {
            status: "failed",
            text: "",
            structured: { sessionId, turnId },
            error: "turn failed",
          };
        }
        const text = this.transcript(sessionId).turns.find((t) => t.turnId === turnId)?.text;
        return {
          status: "completed",
          text: this.opts.taskTextDiffers ? `${text ?? ""} (edited)` : (text ?? ""),
          structured: {
            sessionId,
            turnId,
            status: "completed",
            text: this.opts.structuredTextDiffers ? `${text ?? ""} (edited)` : (text ?? ""),
          },
        };
      },
    });
    const immediate = (structured: Record<string, unknown>): TasksCall => ({
      kind: "immediate",
      settle: async () => ({ status: "completed", text: JSON.stringify(structured), structured }),
    });
    return {
      callTool: async (name, args): Promise<TasksCall> => {
        this.calls.push(`tasks:${name}`);
        if (name === "kiro_delete_session") {
          const sessionId = String(args.sessionId);
          this.remove(sessionId);
          const answer = { sessionId, status: "deleting" };
          if (this.opts.deleteNoTask) {
            return immediate(answer);
          }
          return {
            kind: "task",
            taskId: `task-delete-${sessionId}`,
            settle: async (): Promise<TasksOutcome> => {
              if (this.opts.deleteNeverCompletes) {
                throw new Error("The operation was aborted due to timeout");
              }
              const structured = { sessionId, status: "deleted" };
              return { status: "completed", text: JSON.stringify(structured), structured };
            },
          };
        }
        if (name === "kiro_launch_session") {
          const launched = this.launch(args as { prompt: string; repos: string[]; title?: string });
          return this.opts.noTasks
            ? immediate(launched)
            : taskFor(launched.sessionId, launched.turnId);
        }
        if (name !== "kiro_send_prompt") {
          throw new Error(`the fake Tasks client does not serve ${name}`);
        }
        const sessionId = String(args.sessionId);
        const turn = this.createTurn(sessionId, String(args.prompt));
        return this.opts.noTasks ? immediate({ turn }) : taskFor(sessionId, turn.id);
      },
      close: async () => {},
    };
  }

  /** A fake REST client over this backend. */
  rest(): KiroRemoteClient {
    const wrap = <T>(name: string, fn: () => T): Promise<T> => {
      this.calls.push(`rest:${name}`);
      try {
        return Promise.resolve(fn());
      } catch (err) {
        const message = (err as Error).message;
        const status = message.startsWith("session not found") ? 404 : 409;
        const reason = err instanceof FakeRefusal ? { reason: err.reason } : {};
        return Promise.reject(
          new HttpClientError(status, JSON.stringify({ detail: message, ...reason })),
        );
      }
    };
    const unsupported = () => Promise.reject(new Error("not used by the harness"));
    return {
      capabilities: () =>
        wrap("capabilities", () => ({
          capabilities: {},
          kiroCliVersion: "3.1.0",
          activeSessionCount: 0,
          server: { github: { enabled: false, autoCloseOnMerge: "off" as const } },
        })),
      listModels: () => wrap("listModels", () => ({ models: ["auto"], source: null })),
      launchSession: (_p, args) => wrap("launchSession", () => this.launch(args)),
      getSession: (_p, id) => wrap("getSession", () => this.find(id).row),
      listSessions: unsupported,
      adoptSession: unsupported,
      deleteSession: (_p, id) => wrap("deleteSession", () => this.remove(id)),
      createTurn: (_p, id, args) => wrap("createTurn", () => this.createTurn(id, args.prompt)),
      getTurn: (_p, id, turnId) => wrap("getTurn", () => this.turn(id, turnId)),
      getSessionState: unsupported,
      getWaitState: unsupported,
      getEvents: (_p, id, args) => wrap("getEvents", () => this.read(id, args.after)),
      getActivity: unsupported,
      listPermissions: unsupported,
      cancelTurn: unsupported,
      answerPermission: unsupported,
      setConfig: unsupported,
      linkPullRequest: unsupported,
      unlinkPullRequest: unsupported,
      waitForPullRequest: unsupported,
      stopWaitingForPullRequest: unsupported,
      listFeedEvents: unsupported,
    };
  }
}

/** Deps that throw if any of them is touched. */
export function throwingDeps(): Partial<HarnessDeps> {
  const boom = (name: string) => () => {
    throw new Error(`${name} must not be called`);
  };
  return {
    fetch: boom("fetch") as unknown as typeof fetch,
    inspector: boom("inspector"),
    inspectorRun: boom("inspectorRun"),
    obtainToken: boom("obtainToken"),
    connectMcp: boom("connectMcp"),
    connectView: boom("connectView"),
    rest: boom("rest"),
    sleep: boom("sleep"),
    progress: () => {},
  };
}

/** Fake deps over a FakeKiro with a fake clock. */
export function fakeDeps(
  base: string,
  kiro: FakeKiro,
  over: Partial<HarnessDeps> = {},
): Partial<HarnessDeps> {
  let t = 0;
  kiro.now = () => t;
  return {
    fetch: discoveryFetch(base),
    inspector: async () => [...TOOL_NAMES],
    inspectorRun: async (_url, call) =>
      call.method === "skills/list"
        ? `${JSON.stringify({
            uri: "skill://kiro-remote-sessions/SKILL.md",
            name: "kiro-remote-sessions",
            files: [{ status: "verified" }],
            ok: true,
            outcome: "verified",
          })}\n`
        : JSON.stringify({ result: { tools: TOOL_NAMES.map((name) => ({ name })) } }),
    obtainToken: async () => ({
      tokens: { accessToken: async () => FAKE_TOKEN },
      source: "keychain",
      scopes: ["sessions:read", "sessions:write", "sessions:delete"],
    }),
    connectMcp: async () => kiro.mcp(),
    connectView: () => kiro.view(),
    connectTasks: () => kiro.tasks(),
    rest: () => kiro.rest(),
    now: () => t,
    sleep: async (ms) => {
      t += ms;
    },
    runId: "ABCDEF12",
    progress: () => {},
    turnTimeoutMs: 60_000,
    deleteTimeoutMs: 20_000,
    deletePollMs: 5_000,
    ...over,
  };
}
