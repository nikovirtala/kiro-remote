/**
 * What the page reads from the server, as the page sees it.
 *
 * The page has its own copy of these types and imports nothing from the server's
 * packages: the page is built for a browser and the server's code is not.
 * `ViewActivity` and what it holds are the contract of design section 5.3
 * (docs/design/session-views.md), which the server builds `kiro_view_activity`
 * to. The tests of 1.4 hold this file against the server's own type.
 *
 * Nothing that arrives is trusted to have this shape: {@link decodeActivity} and
 * {@link decodeSession} check it and drop what does not fit.
 */

export type SessionStatus =
  "provisioning" | "running" | "idle" | "awaiting_permission" | "failed" | "deleted";

export type TurnStatus = "queued" | "running" | "completed" | "failed" | "refused" | "cancelled";

export interface ViewActivity {
  session: {
    status: SessionStatus;
    deleting: boolean;
    deletedReason?: "external" | "unconfirmed";
  };
  rows: Array<Step | Said>;
  turns: Turn[];
  queue: { items: Queued[]; omitted: number };
  nextCursor: number;
  more: boolean;
  earlier: boolean;
}

export interface Step {
  kind: "step";
  /** The tool call's id. */
  id: string;
  turnId: string | null;
  title: string;
  /** Kiro's word, such as "pending", "in_progress", "completed" or "failed". */
  status: string;
  /** The first 200 characters. */
  command?: string;
}

export interface Said {
  kind: "said";
  turnId: string | null;
  text: string;
  /** This text alone was over the limit. */
  cut?: true;
}

export interface Turn {
  id: string;
  status: TurnStatus;
  startedBy: "person" | "github";
  /** The first 200 characters of what was asked. */
  asked: string;
  /** Why it failed. */
  reason: string | null;
  startedAt: string | null;
  endedAt: string | null;
}

export interface Queued {
  turnId: string;
  status: "queued" | "delivered" | "failed";
  asked: string;
  reason: string | null;
  queuedAt: string;
}

/** The part of `kiro_get_session`'s answer the page reads: the session's record. */
export interface SessionRecord {
  id: string;
  title: string | null;
  repos: string[];
  status: string;
  updatedAt: string | null;
  links: PullRef[];
  waits: PullRef[];
  /**
   * The server expects to delete the session after a linked pull request merges (core's
   * `closesOnMerge`). False when the record does not say.
   */
  closesOnMerge: boolean;
}

/** A pull request a session is linked to or waits for, as the record names it. */
export interface PullRef {
  /** `owner/repo#n`, as core sends it. The rules of the actions compare pull requests by it. */
  pr: string;
  repo: string;
  number: number;
  /** Only links have it: open, closed, merged or unknown. */
  prState: string | null;
}

/** What a tool call gave back, with the payload already read out of the result. */
export interface ToolOutcome {
  isError: boolean;
  /** `structuredContent`, or the JSON of the first text block, or undefined. */
  payload: unknown;
  /** The first text block, for an error's message. */
  text: string;
}

/** The pieces of a tool result that {@link outcomeOf} reads. */
export interface ToolResultLike {
  isError?: boolean | undefined;
  structuredContent?: unknown;
  content?: ReadonlyArray<{ type: string; text?: string }> | undefined;
}

/** Why an answer could not be used. `notFound` is the server saying the session is not the caller's. */
export class ReadError extends Error {
  readonly notFound: boolean;
  constructor(message: string, notFound = false) {
    super(message);
    this.name = "ReadError";
    this.notFound = notFound;
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const strOrNull = (v: unknown): string | null => (typeof v === "string" ? v : null);

/** Read a tool result: its payload and whether it is an error. */
export function outcomeOf(result: ToolResultLike): ToolOutcome {
  const text = result.content?.find((c) => c.type === "text" && typeof c.text === "string")?.text;
  let payload: unknown;
  if (isRecord(result.structuredContent)) {
    payload = result.structuredContent;
  } else if (text !== undefined && !result.isError) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = undefined;
    }
  }
  return { isError: result.isError === true, payload, text: text ?? "" };
}

/**
 * Whether an error's text is the server saying that the session is not found: core's
 * `SessionNotFoundError` ("session not found: <id>"), as it reaches the page in process, and over
 * REST as the detail of the 404 ("REST API error 404: session not found: <id>"). Other texts that
 * contain the words, such as "ENOTFOUND" (no such host) or "Tool x not found", are other failures.
 */
export function isNotFound(text: string): boolean {
  return /^(?:REST API error 404: )?session not found(?::|$)/i.test(text.trim());
}

/** Turn a failed outcome into the error that says why. */
export function errorOf(outcome: ToolOutcome): ReadError {
  return new ReadError(
    outcome.text || "The server answered with an error",
    isNotFound(outcome.text),
  );
}

const SESSION_STATUSES: readonly string[] = [
  "provisioning",
  "running",
  "idle",
  "awaiting_permission",
  "failed",
  "deleted",
];
const TURN_STATUSES: readonly string[] = [
  "queued",
  "running",
  "completed",
  "failed",
  "refused",
  "cancelled",
];

function decodeRow(v: unknown): Step | Said | undefined {
  if (!isRecord(v)) {
    return undefined;
  }
  const turnId = strOrNull(v.turnId);
  if (v.kind === "step" && typeof v.id === "string") {
    const step: Step = {
      kind: "step",
      id: v.id,
      turnId,
      title: str(v.title) ?? "",
      status: str(v.status) ?? "",
    };
    if (typeof v.command === "string") {
      step.command = v.command;
    }
    return step;
  }
  if (v.kind === "said" && typeof v.text === "string") {
    return v.cut === true
      ? { kind: "said", turnId, text: v.text, cut: true }
      : { kind: "said", turnId, text: v.text };
  }
  return undefined;
}

function decodeTurn(v: unknown): Turn | undefined {
  if (!isRecord(v) || typeof v.id !== "string" || !TURN_STATUSES.includes(String(v.status))) {
    return undefined;
  }
  return {
    id: v.id,
    status: v.status as TurnStatus,
    startedBy: v.startedBy === "github" ? "github" : "person",
    asked: str(v.asked) ?? "",
    reason: strOrNull(v.reason),
    startedAt: strOrNull(v.startedAt),
    endedAt: strOrNull(v.endedAt),
  };
}

function decodeQueued(v: unknown): Queued | undefined {
  if (!isRecord(v) || typeof v.turnId !== "string") {
    return undefined;
  }
  const status = v.status === "failed" || v.status === "delivered" ? v.status : "queued";
  return {
    turnId: v.turnId,
    status,
    asked: str(v.asked) ?? "",
    reason: strOrNull(v.reason),
    queuedAt: str(v.queuedAt) ?? "",
  };
}

function list<T>(v: unknown, decode: (item: unknown) => T | undefined): T[] {
  const out: T[] = [];
  for (const item of Array.isArray(v) ? v : []) {
    const decoded = decode(item);
    if (decoded !== undefined) {
      out.push(decoded);
    }
  }
  return out;
}

/** Check what `kiro_view_activity` answered. Throws {@link ReadError} when it is not an answer. */
export function decodeActivity(payload: unknown): ViewActivity {
  if (!isRecord(payload) || !isRecord(payload.session)) {
    throw new ReadError("The answer is not the session's activity");
  }
  const status = String(payload.session.status);
  if (!SESSION_STATUSES.includes(status) || typeof payload.nextCursor !== "number") {
    throw new ReadError("The answer is not the session's activity");
  }
  const queue = isRecord(payload.queue) ? payload.queue : {};
  return {
    session: {
      status: status as SessionStatus,
      deleting: payload.session.deleting === true,
      // Only a reason the page knows: a server from before the field, or a later one, leaves it out.
      ...(payload.session.deletedReason === "external" ||
      payload.session.deletedReason === "unconfirmed"
        ? { deletedReason: payload.session.deletedReason }
        : {}),
    },
    rows: list(payload.rows, decodeRow),
    turns: list(payload.turns, decodeTurn),
    queue: {
      items: list(queue.items, decodeQueued),
      omitted: typeof queue.omitted === "number" ? queue.omitted : 0,
    },
    nextCursor: payload.nextCursor,
    more: payload.more === true,
    earlier: payload.earlier === true,
  };
}

/**
 * Whether the activity says if the session is being deleted: a `deleting` that is a boolean.
 * A server from before issue `jntc4zjb` has none, and the page then offers no delete (SV-53).
 */
export function hasDeleting(payload: unknown): boolean {
  return (
    isRecord(payload) && isRecord(payload.session) && typeof payload.session.deleting === "boolean"
  );
}

function decodePull(v: unknown): PullRef | undefined {
  if (!isRecord(v) || typeof v.repo !== "string" || typeof v.number !== "number") {
    return undefined;
  }
  return {
    pr: typeof v.pr === "string" && v.pr !== "" ? v.pr : `${v.repo}#${v.number}`,
    repo: v.repo,
    number: v.number,
    prState: strOrNull(v.prState),
  };
}

/** Read a session's record out of `{ session }`. Undefined when the payload has none. */
export function decodeSession(payload: unknown): SessionRecord | undefined {
  const session = isRecord(payload) ? payload.session : undefined;
  if (!isRecord(session) || typeof session.id !== "string") {
    return undefined;
  }
  return {
    id: session.id,
    title: strOrNull(session.title),
    repos: Array.isArray(session.repos)
      ? session.repos.filter((r): r is string => typeof r === "string")
      : [],
    status: str(session.status) ?? "",
    updatedAt: strOrNull(session.updatedAt),
    links: list(session.links, decodePull),
    waits: list(session.waits, decodePull),
    closesOnMerge: session.closesOnMerge === true,
  };
}

/**
 * What `kiro_capabilities` says about the GitHub feature: `{ server: { github: { enabled } } }`.
 * `on` and `off` only when it says so with a boolean. An answer without the section (a server
 * that does not report it) is not "off", it is not known: `unknown`, which the card treats as a
 * failed read.
 */
export function decodeGithub(payload: unknown): "on" | "off" | "unknown" {
  const server = isRecord(payload) ? payload.server : undefined;
  const github = isRecord(server) ? server.github : undefined;
  const enabled = isRecord(github) ? github.enabled : undefined;
  return enabled === true ? "on" : enabled === false ? "off" : "unknown";
}

/** A session as `kiro_list_sessions` lists it: what a row of the list shows, and nothing the list does not have. */
export interface ListedSession {
  id: string;
  title: string | null;
  repos: string[];
  /** Kiro's word for the status, or one the page does not know: shown as it is. */
  status: string;
  /** When the session was last written to. The list is ordered by it (see list.ts). */
  updatedAt: string | null;
}

/** One answer of `kiro_list_sessions`: its sessions, deleted ones included, and where the next page starts. */
export interface SessionsPage {
  sessions: ListedSession[];
  /** Null when there is no later page. */
  cursor: string | null;
}

/**
 * Check what `kiro_list_sessions` answered: `{ sessions, cursor? }`. Throws {@link ReadError}
 * when it is not a list. A session without a usable id is left out, since it cannot be opened.
 */
export function decodeSessions(payload: unknown): SessionsPage {
  if (!isRecord(payload) || !Array.isArray(payload.sessions)) {
    throw new ReadError("The answer is not a list of sessions");
  }
  const sessions: ListedSession[] = [];
  for (const item of payload.sessions) {
    if (!isRecord(item) || sessionIdOf(item.id) === undefined) {
      continue;
    }
    sessions.push({
      id: item.id as string,
      title: strOrNull(item.title),
      repos: Array.isArray(item.repos)
        ? item.repos.filter((r): r is string => typeof r === "string")
        : [],
      status: str(item.status) ?? "",
      updatedAt: strOrNull(item.updatedAt),
    });
  }
  const cursor =
    typeof payload.cursor === "string" && payload.cursor !== "" ? payload.cursor : null;
  return { sessions, cursor };
}

/** A session id the page accepts from the call that opened it. */
export function sessionIdOf(v: unknown): string | undefined {
  return typeof v === "string" && /^[\w.:-]{1,128}$/.test(v) ? v : undefined;
}

/**
 * The id in the server's "not found" of a session, the text of a failed call that names it: core's
 * `SessionNotFoundError`, "session not found: <id>", with the reason its owner is told in brackets
 * after it (deleted outside kiro-remote, a delete that Kiro never confirmed), in process or over REST.
 */
function notFoundIdOf(outcome: ToolOutcome): string | undefined {
  return outcome.isError && isNotFound(outcome.text)
    ? sessionIdOf(
        /^(?:REST API error 404: )?session not found: ([^\s()]+)(?: \(.*\))?$/i.exec(
          outcome.text.trim(),
        )?.[1],
      )
    : undefined;
}

/** What the page takes from the call that opened it: the id, and a title kept for a deleted session. */
export interface Opening {
  sessionId?: string;
  title?: string;
}

/**
 * The id from the call's arguments, else from its result: the session's record, or the server
 * saying that the session named is not found, for a host that sends no arguments (the MCP
 * Inspector 2.21 sends no `tool-input` when it opens a card from an address). Nothing else is
 * read (SV-20).
 */
export function openingOf(
  args: Record<string, unknown> | undefined,
  result: ToolResultLike | undefined,
): Opening {
  const opening: Opening = {};
  const fromArgs = sessionIdOf(args?.sessionId);
  const record = result ? decodeSession(outcomeOf(result).payload) : undefined;
  const sessionId =
    fromArgs ?? sessionIdOf(record?.id) ?? (result ? notFoundIdOf(outcomeOf(result)) : undefined);
  if (sessionId !== undefined) {
    opening.sessionId = sessionId;
  }
  if (record?.title && record.id === sessionId) {
    opening.title = record.title;
  }
  return opening;
}
