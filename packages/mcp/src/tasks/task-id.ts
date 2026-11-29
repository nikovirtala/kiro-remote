/**
 * The task id: an opaque string that names the kind of work a task follows and
 * the records it reads, with its creation time and TTL, so `tasks/get` needs no
 * lookup table (the Lambda holds no state between requests).
 *
 * Forms (base64url of a JSON array):
 *  - a turn: `[1, sessionId, turnId, createdAtMs, ttlMs]`, the form every task
 *    had before kinds existed. Turn tasks keep it, so an id handed out before
 *    stays valid and a turn task has one id for good.
 *  - another kind: `[2, kind, ...fields, createdAtMs, ttlMs]`, with
 *    `["delete", sessionId]` and `["wait", sessionId, pr, sinceMs]` (pr:
 *    owner/repo#n; since: when the wait was registered, which tells its wake from
 *    an earlier wait's for the same PR).
 *
 * Decoding is strict: anything that is not exactly one of these shapes, or that
 * would encode to a different string, is not a task id, and the caller answers
 * "Task not found". Nothing here is a credential: every read behind a task id
 * still checks that the caller owns the session.
 */

/** Session and turn ids are ULIDs in production and short slugs in tests; both fit. */
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
/** A pull request as `owner/repo#n`, the form the wait tools take. */
const PR_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9._-]{1,100}#[1-9][0-9]{0,9}$/;
/** A decoded id longer than this is not one we minted. */
const MAX_ENCODED_LENGTH = 512;

/** The kinds of work a task follows. */
export type TaskKind = "turn" | "delete" | "wait";

interface RefTimes {
  /** Epoch milliseconds the task was created. */
  createdAtMs: number;
  /** How long the task stays readable from creation, in milliseconds; null: without limit. */
  ttlMs: number | null;
}

/** A task that follows one turn of one session. It carries no `kind`: a ref without one is a turn. */
export interface TurnTaskRef extends RefTimes {
  kind?: undefined;
  sessionId: string;
  turnId: string;
}

/** A task that follows the deletion of a session. */
export interface DeleteTaskRef extends RefTimes {
  kind: "delete";
  sessionId: string;
}

/** A task that follows a session's wait for a pull request, to the wake turn it causes. */
export interface WaitTaskRef extends RefTimes {
  kind: "wait";
  sessionId: string;
  pr: string;
  /** Epoch milliseconds the wait was registered: a wake of an earlier wait for the PR is older. */
  sinceMs: number;
}

/** What a task id names. */
export type TaskRef = TurnTaskRef | DeleteTaskRef | WaitTaskRef;

/** The kind of work a ref follows. */
export function kindOf(ref: TaskRef): TaskKind {
  return ref.kind ?? "turn";
}

export function encodeTaskId(ref: TaskRef): string {
  const times = [ref.createdAtMs, ref.ttlMs];
  let array: unknown[];
  switch (ref.kind) {
    case undefined:
      array = [1, ref.sessionId, ref.turnId, ...times];
      break;
    case "delete":
      array = [2, "delete", ref.sessionId, ...times];
      break;
    case "wait":
      array = [2, "wait", ref.sessionId, ref.pr, ref.sinceMs, ...times];
      break;
  }
  return Buffer.from(JSON.stringify(array), "utf8").toString("base64url");
}

const isId = (v: unknown): v is string => typeof v === "string" && ID_PATTERN.test(v);

function timesOf(createdAtMs: unknown, ttlMs: unknown): RefTimes | undefined {
  if (
    typeof createdAtMs !== "number" ||
    !Number.isSafeInteger(createdAtMs) ||
    createdAtMs < 0 ||
    !(ttlMs === null || (typeof ttlMs === "number" && Number.isSafeInteger(ttlMs) && ttlMs > 0))
  ) {
    return undefined;
  }
  return { createdAtMs, ttlMs: ttlMs as number | null };
}

/** The ref a decoded array names, before the canonical check. */
function refOf(parsed: unknown[]): TaskRef | undefined {
  if (parsed[0] === 1 && parsed.length === 5) {
    const [, sessionId, turnId, createdAtMs, ttlMs] = parsed;
    const times = timesOf(createdAtMs, ttlMs);
    return isId(sessionId) && isId(turnId) && times ? { sessionId, turnId, ...times } : undefined;
  }
  if (parsed[0] !== 2) {
    return undefined;
  }
  if (parsed[1] === "delete" && parsed.length === 5) {
    const [, , sessionId, createdAtMs, ttlMs] = parsed;
    const times = timesOf(createdAtMs, ttlMs);
    return isId(sessionId) && times ? { kind: "delete", sessionId, ...times } : undefined;
  }
  if (parsed[1] === "wait" && parsed.length === 7) {
    const [, , sessionId, pr, sinceMs, createdAtMs, ttlMs] = parsed;
    const times = timesOf(createdAtMs, ttlMs);
    return isId(sessionId) &&
      typeof pr === "string" &&
      PR_PATTERN.test(pr) &&
      typeof sinceMs === "number" &&
      Number.isSafeInteger(sinceMs) &&
      sinceMs >= 0 &&
      times
      ? { kind: "wait", sessionId, pr, sinceMs, ...times }
      : undefined;
  }
  return undefined;
}

/** The task a string names, or undefined when it is not a task id this server minted. */
export function decodeTaskId(taskId: string): TaskRef | undefined {
  if (
    taskId.length === 0 ||
    taskId.length > MAX_ENCODED_LENGTH ||
    !/^[A-Za-z0-9_-]+$/.test(taskId)
  ) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(taskId, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) {
    return undefined;
  }
  const ref = refOf(parsed);
  // Re-encoding must give the same string, so one task has one id.
  return ref && encodeTaskId(ref) === taskId ? ref : undefined;
}
