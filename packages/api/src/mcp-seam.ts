/**
 * The /mcp Streamable HTTP route seam AND the single canonical
 * {@link KiroRemoteClient} interface.
 *
 * FEAT-005 owns the transport boundary: the /mcp route is authenticated with
 * core's authenticate() (so an unauthenticated request gets the exact 401 with
 * the WWW-Authenticate resource_metadata challenge and /mcp is a proper RFC
 * 9728 protected resource), and a clean, single entry point is exposed for
 * FEAT-006 to plug in the MCP server implementation.
 *
 * FEAT-006 implements the MCP server over the ONE {@link KiroRemoteClient}
 * interface defined here. There is exactly one definition of this interface in
 * the whole workspace -- it lives in this seam file and @nikovirtala/kiro-remote-mcp
 * imports it, so the in-process variant (which calls the core service
 * directly, no self-HTTP) and the HTTP variant (which calls the REST API with
 * the user's bearer token) share an identical contract and the MCP tools never
 * branch on transport.
 *
 * Why the interface lives here and not in @nikovirtala/kiro-remote-mcp: @nikovirtala/kiro-remote-mcp
 * depends on @nikovirtala/kiro-remote-api for the {@link McpTransportHandler} seam types,
 * so the dependency edge is mcp -> api. Putting the client interface here keeps
 * that edge acyclic while still letting FEAT-006 build both implementations
 * against the single canonical definition.
 *
 * FEAT-006 provides an {@link McpTransportHandler} to {@link ApiContext.mcp};
 * until then the route authenticates and returns 501 capability-unavailable so
 * the contract (auth boundary + protected-resource advertisement) is testable.
 */

import type {
  Action,
  ActivityArgs,
  FeedPage,
  Principal,
  Resource,
  ViewActivity,
} from "@nikovirtala/kiro-remote-core";

/* -------------------------------------------------------------------------- */
/* Plain data shapes the client returns (transport-agnostic)                  */
/* -------------------------------------------------------------------------- */

/** A session row as the MCP tools and REST API expose it. */
export interface ClientSession {
  id: string;
  kiroSessionId: string | null;
  title: string | null;
  repos: string[];
  mode: string | null;
  model: string | null;
  effort: string | null;
  status: string;
  activeTurnId: string | null;
  eventSeq: number;
  createdAt: string;
  updatedAt: string;
  /**
   * `external`: Kiro said the session no longer exists, so kiro-remote closed its record.
   * `unconfirmed`: the delete was never confirmed by Kiro, so the session may live on there. A list shows both.
   */
  deletedReason?: "external" | "unconfirmed";
  /** Present, and `true`, only while the session is being deleted (a delete was accepted, it is not `deleted` yet). */
  deleting?: true;
  /** Linked pull requests (present when the session is fetched by id). */
  links?: ClientLink[];
  /** Pull requests the session waits for (present when the session is fetched by id). */
  waits?: ClientWait[];
  /** The session's prompt queue, oldest first (present when the session is fetched by id). */
  queue?: ClientQueuedPrompt[];
  /**
   * Whether to expect the deployment to delete this session after a linked PR merges: the server's
   * `GITHUB_AUTO_CLOSE_ON_MERGE` is `after_turn` and a linked PR is open or unknown. An
   * expectation, not a promise: a PR closed unmerged, a failed post-merge turn, queued prompts
   * (they defer it) and a PR still open after the merge each keep the session. Present when the
   * session is fetched by id.
   */
  closesOnMerge?: boolean;
}

/** A prompt on a session's queue. `reason` says why a `failed` one will not run. */
export interface ClientQueuedPrompt {
  turnId: string;
  status: "queued" | "delivered" | "started" | "failed";
  queuedAt: string;
  reason: string | null;
}

/** A pull request linked to a session. */
export interface ClientLink {
  pr: string;
  repo: string;
  number: number;
  linkedBy: "harvest" | "trailer" | "manual";
  linkedAt: string;
  prState: "open" | "closed" | "merged" | "unknown";
  headSha: string | null;
}

/** A pull request a session waits for: it is woken once when the PR merges or closes. */
export interface ClientWait {
  pr: string;
  repo: string;
  number: number;
  source: "mcp" | "rest" | "trailer";
  createdAt: string;
}

/** A session's status as its owner sees it, deleted included (getSessionState). */
export interface ClientSessionState {
  id: string;
  status: string;
  updatedAt: string;
  /** Only for a deleted session that is not a plain delete: see {@link ClientSession.deletedReason}. */
  deletedReason?: "external" | "unconfirmed";
}

/** Where a session's wait for a pull request stands, as its owner sees it (getWaitState). */
export interface ClientWaitState {
  sessionId: string;
  pr: string;
  sessionStatus: string;
  waiting: boolean;
  wake: {
    id: string;
    outcome: "merged" | "closed" | "gone";
    status: "pending" | "delivered" | "dropped";
    turnId: string | null;
    dropReason: string | null;
    createdAt: string;
    /** Turns claimed for the wake that ended with `not_sent`; the sixth drops it with `not_sent`. */
    unsentAttempts?: number;
    /** When a pending wake is due. */
    notBefore?: string;
  } | null;
}

/**
 * What the session view shows of a session (getActivity): steps and texts, turns, queue, status and
 * a cursor. The shape is the core's, docs/design/session-views.md section 5.3.
 */
export type ClientActivity = ViewActivity;

/** What getActivity reads from: `after` the last seq read, `turns` the ones the view shows running. */
export type ClientActivityArgs = ActivityArgs;

/** A single normalized event row. */
export interface ClientEvent {
  seq: number;
  sessionId: string;
  turnId: string | null;
  type: string;
  rawType: string;
  replay: boolean;
  ts: string;
  payload: unknown;
}

/** The result of an events read: the rows plus the long-poll cursor state. */
export interface ClientEventsPage {
  events: ClientEvent[];
  nextCursor: number;
  turnStatus: string | null;
  /** Present, and `true`, only while the session is being deleted. */
  deleting?: true;
  /** Present when later events are stored but held back behind a missing one; poll again. */
  held?: true;
}

/** A turn row. */
export interface ClientTurn {
  id: string;
  sessionId: string;
  status: string;
  stopReason: string | null;
  startedAt: string | null;
  endedAt: string | null;
  /** Why the turn started (a person, or a GitHub event). */
  trigger?: { source: "user" | "github"; deliveryIds: string[] };
  /**
   * How the prompt was sent, while the turn is read from the session's queue (it has not started):
   * with whenBusy `queue`, `steer` or `reject`, or as a launch's first turn (`launch`).
   */
  sentAs?: "queue" | "steer" | "reject" | "launch";
  /**
   * Set with `status: "failed"` and `stopReason: "session_deleted"` for a turn that has its own
   * record, once its session is deleted: `true` when the turn had ended by itself before the delete
   * (the record says completed, and is reported failed because the session is gone), `false` when
   * the delete ended it. Absent for a prompt that failed on the queue (it never ran: `sentAs` is
   * set), and from a server that predates the field.
   */
  endedBeforeDelete?: boolean;
}

/** A permission request row. */
export interface ClientPermission {
  requestId: string;
  toolCallId: string;
  toolCall: Record<string, unknown>;
  options: unknown[];
  consent: Record<string, unknown> | null;
  status: string;
  answer: Record<string, unknown> | null;
}

/** The server's advertised capabilities snapshot. */
export interface ClientCapabilities {
  capabilities: Record<string, unknown>;
  kiroCliVersion: string | null;
  activeSessionCount: number;
  /** What the server itself does, apart from the capabilities kiro-cli publishes. */
  server: {
    github: {
      /** The GitHub feature is deployed. */
      enabled: boolean;
      /** `after_turn`: the server deletes a session after its post-merge turn. Always `off` when GitHub is off. */
      autoCloseOnMerge: "off" | "after_turn";
    };
  };
}

/** Options for the state-changing client methods. */
export interface WriteOptions {
  /**
   * Caller-supplied idempotency key. When set, the call is deduplicated for 24h
   * per caller (the in-process client wraps the service call; the HTTP client
   * sends it as the Idempotency-Key header). When unset, no deduplication is
   * added (the HTTP client still sends a fresh key on POSTs).
   */
  idempotencyKey?: string;
}

/**
 * The single client interface the MCP server (FEAT-006) is written against.
 * The in-process variant (used by the /mcp Streamable HTTP transport mounted in
 * the API) calls the core service directly; the HTTP variant (used by the
 * stdio CLI) calls the REST API over HTTP with the user's bearer token. Only
 * the method SHAPES are fixed here.
 *
 * Every method takes the authenticated {@link Principal} so authorize() runs
 * with the caller's scopes exactly as it does for the REST routes.
 */
export interface KiroRemoteClient {
  capabilities(principal: Principal): Promise<ClientCapabilities>;

  listModels(principal: Principal): Promise<{ models: string[]; source: string | null }>;

  launchSession(
    principal: Principal,
    args: {
      prompt: string;
      repos: string[];
      title?: string;
      mode?: string;
      model?: string;
      effort?: string;
    },
    opts?: WriteOptions,
  ): Promise<{ sessionId: string; turnId: string | null }>;

  adoptSession(
    principal: Principal,
    args: { kiroSessionId: string },
    opts?: WriteOptions,
  ): Promise<{ sessionId: string }>;

  listSessions(
    principal: Principal,
    args: { limit: number; cursor?: string; status?: string },
  ): Promise<{ sessions: ClientSession[]; cursor?: string }>;

  getSession(principal: Principal, sessionId: string): Promise<ClientSession>;

  deleteSession(principal: Principal, sessionId: string, opts?: WriteOptions): Promise<void>;

  createTurn(
    principal: Principal,
    sessionId: string,
    args: { prompt: string; whenBusy: "steer" | "queue" | "reject" },
    opts?: WriteOptions,
  ): Promise<ClientTurn>;

  /** The caller's own session's status, deleted included; null when it is missing or another user's. */
  getSessionState(principal: Principal, sessionId: string): Promise<ClientSessionState | null>;

  /**
   * Where the caller's session's wait for `pr` stands: registered, fired, and its wake. `since` is
   * when the wait was registered. Null when the session is missing or another user's.
   */
  getWaitState(
    principal: Principal,
    sessionId: string,
    pr: string,
    since: string,
  ): Promise<ClientWaitState | null>;

  /**
   * Where one turn stands: its row, or the prompt still on the session's queue (or failed there,
   * `stopReason` then names why). `null` when the session is not the caller's or the turn does not
   * exist, the same answer for both. Both clients also answer for a deleted session the caller owned
   * (a turn that had not settled, or had completed, is `failed` with `stopReason` "session_deleted",
   * and `endedBeforeDelete` says which). A server that predates this reads a deleted session as
   * not found over REST, so the HTTP client then answers `null` for it.
   */
  getTurn(principal: Principal, sessionId: string, turnId: string): Promise<ClientTurn | null>;

  getEvents(
    principal: Principal,
    sessionId: string,
    args: { after: number; wait: number; types?: string[] },
  ): Promise<ClientEventsPage>;

  /**
   * What the session view shows of the caller's session, in one bounded read that does not wait.
   * It also answers for the caller's own deleted session (status `deleted`, no rows). A missing
   * session and another user's throw the same not-found error (a 404 over HTTP).
   */
  getActivity(
    principal: Principal,
    sessionId: string,
    args: ClientActivityArgs,
  ): Promise<ClientActivity>;

  listPermissions(
    principal: Principal,
    sessionId: string,
    args: { status?: string },
  ): Promise<{ permissions: ClientPermission[] }>;

  cancelTurn(principal: Principal, sessionId: string, opts?: WriteOptions): Promise<void>;

  answerPermission(
    principal: Principal,
    sessionId: string,
    requestId: string,
    args: { optionId: string; consent?: Record<string, unknown> },
    opts?: WriteOptions,
  ): Promise<void>;

  setConfig(
    principal: Principal,
    sessionId: string,
    args: { model?: string; effort?: string; mode?: string },
    opts?: WriteOptions,
  ): Promise<void>;

  /** Link a pull request (`owner/repo#n` or a URL) to a session. */
  linkPullRequest(
    principal: Principal,
    sessionId: string,
    args: { pr: string },
    opts?: WriteOptions,
  ): Promise<ClientLink>;

  /** Remove a pull request link from a session. */
  unlinkPullRequest(
    principal: Principal,
    sessionId: string,
    args: { pr: string },
    opts?: WriteOptions,
  ): Promise<void>;

  /** The account's change feed after a cursor: link and wait changes and every wake with its cause. */
  listFeedEvents(principal: Principal, args: { after: number; limit: number }): Promise<FeedPage>;

  /** Wake the session once when a pull request (`owner/repo#n` or a URL) merges or closes. */
  waitForPullRequest(
    principal: Principal,
    sessionId: string,
    args: { pr: string },
    opts?: WriteOptions,
  ): Promise<ClientWait>;

  /** Stop waiting for a pull request. */
  stopWaitingForPullRequest(
    principal: Principal,
    sessionId: string,
    args: { pr: string },
    opts?: WriteOptions,
  ): Promise<void>;
}

/** The request context handed to the MCP transport handler by the router. */
export interface McpTransportRequest {
  /** The authenticated caller (authenticate() already ran). */
  principal: Principal;
  /** HTTP method of the /mcp request. */
  method: string;
  /** Lower-cased request headers. */
  headers: Record<string, string>;
  /** Raw request body (JSON-RPC payload for Streamable HTTP). */
  body?: string;
}

/** The transport handler FEAT-006 registers on {@link ApiContext.mcp}. */
export interface McpTransportHandler {
  handle(req: McpTransportRequest): Promise<{
    status: number;
    headers: Record<string, string>;
    body: string;
  }>;
}

/** Re-exported for the client variant FEAT-006 builds against the service. */
export type { Action, Resource };
