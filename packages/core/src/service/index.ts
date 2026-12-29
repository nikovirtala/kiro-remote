/**
 * The service layer: pure functions callable from any trigger (API Lambda, MCP
 * server, tests). They are NOT Lambda-handler logic; they take an injected
 * {@link ServiceDeps} and return plain data.
 *
 * Writes ENQUEUE a command onto the SQS FIFO queue (the bridge executes it).
 * Reads derive everything from the event log plus session/turn rows, so no
 * endpoint returns anything not already durable.
 *
 * launchSession enforces:
 *   - MAX_CLOUD_SESSIONS (caller's own active count) -> ConcurrencyLimitError (429)
 *   - ALLOWED_REPOS glob allow-list                  -> RepoNotAllowedError  (403)
 */

import { ulid } from "ulid";
import type { Principal } from "../auth/authenticate.ts";
import { authorize } from "../auth/authorize.ts";
import {
  EVENTS_MAX_PAGES_PER_POLL,
  EVENTS_MAX_WAIT_SECONDS,
  EVENTS_POLL_INTERVAL_MS,
  MAX_CLOUD_SESSIONS,
} from "../config.ts";
import type { TurnStatus } from "../domain.ts";
import {
  type AutoCloseOnMerge,
  closesOnMerge,
  type ServerInfo,
  serverInfo,
} from "../github/auto-close.ts";
import { trailerInstruction } from "../github/pr-ref.ts";
import type { GithubQueue } from "../github/queue.ts";
import { sessionPk } from "../repo/keys.ts";
import {
  ConcurrentModificationError,
  type EffectMark,
  type IdempotencyHold,
  type Repository,
} from "../repo/repository.ts";
import type {
  EventItem,
  PrWaitItem,
  QueuedPromptItem,
  QueuedPromptStatus,
  SessionMetaItem,
} from "../repo/types.ts";
import type { FeedSource } from "../schemas/feed.ts";
import type {
  EventView,
  QueuedPromptView,
  SessionView,
  TurnView,
  WaitView,
} from "../schemas/index.ts";
import { matchesAllowList } from "./allowlist.ts";
import type { CommandQueue } from "./commands.ts";
import { deletingField, isDeleting, refuseWhenDeleting } from "./deleting.ts";
import {
  ConcurrencyLimitError,
  InvalidStateError,
  RepoNotAllowedError,
  SessionNotFoundError,
} from "./errors.ts";
import { untilGap } from "./event-gap.ts";
import { failOpenQueuedPrompts, failQueuedPrompt, openQueuedPrompts } from "./queue.ts";

export interface ServiceDeps {
  repo: Repository;
  queue: CommandQueue;
  /** Glob allow-list of permitted repos (owner/name patterns). */
  allowedRepos: readonly string[];
  /** Injectable clock. */
  now?: () => number;
  /** Injectable id generator for determinism in tests. */
  newId?: () => string;
  /** Injectable sleep used by the events long-poll, so tests need not wait. */
  sleep?: (ms: number) => Promise<void>;
  /**
   * Ask the agent to put a `Kiro-Remote-Session: <id>` trailer in any PR body
   * it writes (the launch prompt gains one line). Absent means off; the
   * construct only sets it when the GitHub feature is deployed.
   */
  prTrailer?: "on" | "off";
  /**
   * The GitHub queue, to ask the GitHub consumer to read an awaited PR when a wait is registered
   * (the API holds no GitHub credentials). Absent when the GitHub feature is not deployed; waits
   * are then refused.
   */
  githubQueue?: GithubQueue;
  /**
   * Counts what the service cannot tell the caller: a wait whose first check the GitHub queue
   * refused (`WaitChecksNotAsked`, by `source`). The API wires it to its metrics; absent in tests.
   */
  metrics?: ServiceMetrics;
  /**
   * `GITHUB_AUTO_CLOSE_ON_MERGE` as the deployment sets it. Absent means `off`. It only counts while
   * the GitHub feature is deployed (see {@link getServerInfo}).
   */
  githubAutoCloseOnMerge?: AutoCloseOnMerge;
}

/** The counts the service layer emits (see {@link ServiceDeps.metrics}). */
export interface ServiceMetrics {
  waitCheckNotAsked(source: "mcp" | "rest"): void;
}

/** The server-owned facts for kiro_capabilities: whether GitHub is deployed and the auto-close setting. */
export function getServerInfo(deps: ServiceDeps): ServerInfo {
  return serverInfo({
    githubEnabled: deps.githubQueue !== undefined,
    autoCloseOnMerge: deps.githubAutoCloseOnMerge,
  });
}

/** The auto-close setting in force: `off` unless the GitHub feature is deployed. */
function effectiveAutoClose(deps: ServiceDeps): AutoCloseOnMerge {
  return getServerInfo(deps).github.autoCloseOnMerge;
}

const ACTIVE_STATUSES = new Set(["provisioning", "running", "idle", "awaiting_permission"]);

function nowIso(deps: ServiceDeps): string {
  return new Date(deps.now?.() ?? Date.now()).toISOString();
}

function genId(deps: ServiceDeps): string {
  return deps.newId?.() ?? ulid();
}

/**
 * What a call that runs under an idempotency key carries: the ids its first run minted and kept on
 * the key's reservation, in the order the call uses them (launch: session, first turn, command;
 * adopt: session, command; prompt: turn, command; delete, set config, cancel, answer permission and
 * steer: command; link, unlink, wait and stop waiting mint none), and whether this run took the
 * key over from a run that died. Ids are kept, not derived from the login and the key, because a
 * call that fails releases its key and its retry must not meet the failed run's rows: a release
 * deletes the reservation and the next run mints new ids.
 *
 * A run with ids finishes what the first began instead of starting again: it finds its own rows,
 * does not count them against what it checks, and sends the command again under the same ids.
 */
export interface IdempotentRun {
  ids: readonly string[];
  recovered: boolean;
  /**
   * The key this run holds. A write that has no row to keep its ids on (link, unlink, wait, stop
   * waiting) records its answer on the reservation in the transaction of the write itself
   * ({@link effectMark}). Absent for a run built by hand (tests).
   */
  hold?: IdempotencyHold;
  /**
   * What the run that died recorded with its write, when it got that far: the answer it would have
   * given (see {@link effectMark}). Only a run that took the key over has it.
   */
  effect?: Record<string, unknown>;
}

/** The record a write makes on the run's reservation, or none for a call without a key. */
export function effectMark(
  run: IdempotentRun | undefined,
  effect: Record<string, unknown>,
): EffectMark | undefined {
  return run?.hold ? { hold: run.hold, effect } : undefined;
}

/** The ids a call with `count` ids uses, minted the way the service mints its own. */
export function mintCallIds(count: number, newId: () => string = ulid): string[] {
  return Array.from({ length: count }, () => newId());
}

/** Hands out the run's ids in order, then falls back to minting (a call without a key). */
function idSource(deps: ServiceDeps, run: IdempotentRun | undefined): () => string {
  let next = 0;
  return () => (run && next < run.ids.length ? (run.ids[next++] as string) : genId(deps));
}

function isConditionFailure(err: unknown): boolean {
  return (err as { name?: string }).name === "ConditionalCheckFailedException";
}

function toSessionView(item: SessionMetaItem): SessionView {
  return {
    id: item.id,
    kiroSessionId: item.kiroSessionId,
    title: item.title,
    repos: item.repos,
    mode: item.mode,
    model: item.model,
    effort: item.effort,
    status: item.status,
    activeTurnId: item.activeTurnId,
    eventSeq: item.eventSeq,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    ...(item.deletedReason ? { deletedReason: item.deletedReason } : {}),
    // Only while it is being deleted, as `deletedReason` is only there for a session that has one.
    ...deletingField(item),
  };
}

/** How many of a session's queued prompts GET /v1/sessions/{id} lists, newest last (the open ones are always in it). */
const QUEUE_VIEW_MAX = 50;

export function toQueuedPromptView(q: QueuedPromptItem): QueuedPromptView {
  return { turnId: q.id, status: q.status, queuedAt: q.queuedAt, reason: q.failReason };
}

export function toWaitView(w: PrWaitItem): WaitView {
  return { pr: w.pr, repo: w.repo, number: w.number, source: w.source, createdAt: w.createdAt };
}

/** Load a session and assert the principal owns it, else 404 (hide existence). */
export async function loadOwned(
  deps: ServiceDeps,
  principal: Principal,
  id: string,
): Promise<SessionMetaItem> {
  const item = await deps.repo.getSession(id);
  if (!item || item.status === "deleted" || item.createdBy !== principal.sub) {
    // Its own owner is told when Kiro deleted the session (outside kiro-remote), or when its delete
    // was never confirmed (the session may live on: ADR 25z69sk5): nobody else learns anything
    // about a session that is not theirs.
    throw new SessionNotFoundError(id, notFoundWhy(item, principal));
  }
  return item;
}

/**
 * What the "not found" of a session says about why, to its own owner only. `external`: Kiro deleted
 * it outside kiro-remote. `unconfirmed`: the delete was the owner's, but Kiro never confirmed it,
 * so the session may live on and hold a slot there: the text sends the person to Kiro Web.
 */
function notFoundWhy(item: SessionMetaItem | null, principal: Principal): string | undefined {
  if (item?.status !== "deleted" || item.createdBy !== principal.sub) {
    return undefined;
  }
  switch (item.deletedReason) {
    case "external":
      return NOT_FOUND_WHY.external;
    case "unconfirmed":
      return NOT_FOUND_WHY.unconfirmed;
    default:
      return undefined;
  }
}

/** The reasons that {@link notFoundWhy} gives, by `deletedReason`: the page reads the id before them. */
export const NOT_FOUND_WHY = {
  external: "deleted outside kiro-remote",
  unconfirmed:
    "its delete was not confirmed by Kiro: look for the session in Kiro Web, it may still be there",
} as const;

/**
 * {@link loadOwned} for a call that changes the session: a session that is being deleted is refused
 * with 409 and the reason `session_deleting` ({@link refuseWhenDeleting}, the one check). A call
 * that may change such a session (a delete, an unlink, the end of a wait) loads it with
 * {@link loadOwned} or reads it itself; `ACCEPTED_WHEN_DELETING` lists them. The refusal is a
 * politeness: the mark does not change `version`, so a call that read the session just before it
 * is caught by the repository or the bridge (`REFUSED_WHEN_DELETING` says which, for each call).
 */
export async function loadOwnedForChange(
  deps: ServiceDeps,
  principal: Principal,
  id: string,
): Promise<SessionMetaItem> {
  const item = await loadOwned(deps, principal, id);
  refuseWhenDeleting(item);
  return item;
}

export interface LaunchSessionArgs {
  prompt: string;
  repos: string[];
  title?: string;
  mode?: string;
  model?: string;
  effort?: string;
}

/**
 * What a launch answers: the new session, and the id its first turn runs under (the prompt is on
 * the session's queue under that id before the launch command is sent).
 */
export type LaunchedSession = SessionView & { firstTurnId: string };

export async function launchSession(
  deps: ServiceDeps,
  principal: Principal,
  args: LaunchSessionArgs,
  run?: IdempotentRun,
): Promise<LaunchedSession> {
  authorize(principal, "launch");

  // 403: every requested repo must satisfy the allow-list.
  const denied = args.repos.filter((r) => !matchesAllowList(r, deps.allowedRepos));
  if (denied.length > 0) {
    throw new RepoNotAllowedError(denied);
  }

  // A retry of a run that died finds the session that run wrote: it is not counted against the
  // limit, and the launch goes on with it.
  const earlier = run?.ids[0] ? await deps.repo.getSession(run.ids[0]) : null;

  // 429: the caller's own active cloud-session count must be under the cap.
  if (!earlier) {
    const { items } = await deps.repo.listSessionsByUser(principal.sub, { limit: 100 });
    const active = items.filter((s) => ACTIVE_STATUSES.has(s.status)).length;
    if (active >= MAX_CLOUD_SESSIONS) {
      throw new ConcurrencyLimitError(MAX_CLOUD_SESSIONS, active);
    }
  }

  const nextId = idSource(deps, run);
  const id = nextId();
  const turnId = nextId();
  const commandId = nextId();
  const ts = nowIso(deps);
  const meta: SessionMetaItem = {
    PK: sessionPk(id),
    SK: "META",
    id,
    kiroSessionId: null,
    title: args.title ?? null,
    repos: args.repos,
    agent: null,
    mode: args.mode ?? null,
    model: args.model ?? null,
    effort: args.effort ?? null,
    status: "provisioning",
    activeTurnId: null,
    eventSeq: 0,
    createdBy: principal.sub,
    createdAt: ts,
    updatedAt: ts,
    version: 0,
    GSI1PK: `USER#${principal.sub}`,
    GSI1SK: ts,
  };
  const session = earlier ?? (await putOwnSession(deps, meta, run));

  // The first turn is on the session's queue, claimed for the launch command, from the moment this
  // call returns: readable under its id, and failed with a reason if it never runs.
  const prompt =
    deps.prTrailer === "on" ? `${args.prompt}\n\n${trailerInstruction(id)}` : args.prompt;
  await deps.repo.putQueuedPrompt({
    sessionId: id,
    id: turnId,
    prompt,
    sentAs: "launch",
    claimed: true,
  });
  if (session.status !== "provisioning") {
    // The run that died got as far as the bridge: the launch is under way.
    return { ...toSessionView(session), firstTurnId: turnId };
  }
  try {
    await deps.queue.enqueue({
      kind: "launch",
      sub: principal.sub,
      sessionId: id,
      commandId,
      turnId,
      prompt,
      repos: args.repos,
      ...(args.title ? { title: args.title } : {}),
      ...(args.mode ? { mode: args.mode } : {}),
      ...(args.model ? { model: args.model } : {}),
      ...(args.effort ? { effort: args.effort } : {}),
    });
  } catch (err) {
    await failQueuedPrompt(deps, id, turnId, { reason: "not_sent", source: "rest" }).catch(
      () => undefined,
    );
    throw err;
  }

  return { ...toSessionView(session), firstTurnId: turnId };
}

/**
 * Write the session row a call minted. A run that carries ids may find the row already there (the
 * run before it, or the same run twice): it goes on with that row. Without ids the row is new, so a
 * refusal is a real conflict.
 */
async function putOwnSession(
  deps: ServiceDeps,
  meta: SessionMetaItem,
  run: IdempotentRun | undefined,
): Promise<SessionMetaItem> {
  try {
    await deps.repo.putSession(meta);
    return meta;
  } catch (err) {
    if (run && isConditionFailure(err)) {
      return (await deps.repo.getSession(meta.id)) ?? meta;
    }
    throw err;
  }
}

export async function adoptSession(
  deps: ServiceDeps,
  principal: Principal,
  args: { kiroSessionId: string },
  run?: IdempotentRun,
): Promise<SessionView> {
  authorize(principal, "launch");

  const earlier = run?.ids[0] ? await deps.repo.getSession(run.ids[0]) : null;

  // 429: adopting still consumes a cloud-session slot, so the cap applies.
  if (!earlier) {
    const { items } = await deps.repo.listSessionsByUser(principal.sub, { limit: 100 });
    const active = items.filter((s) => ACTIVE_STATUSES.has(s.status)).length;
    if (active >= MAX_CLOUD_SESSIONS) {
      throw new ConcurrencyLimitError(MAX_CLOUD_SESSIONS, active);
    }
  }

  const nextId = idSource(deps, run);
  const id = nextId();
  const commandId = nextId();
  const ts = nowIso(deps);
  const meta: SessionMetaItem = {
    PK: sessionPk(id),
    SK: "META",
    id,
    kiroSessionId: args.kiroSessionId,
    title: null,
    repos: [],
    agent: null,
    mode: null,
    model: null,
    effort: null,
    status: "provisioning",
    activeTurnId: null,
    eventSeq: 0,
    createdBy: principal.sub,
    createdAt: ts,
    updatedAt: ts,
    version: 0,
    GSI1PK: `USER#${principal.sub}`,
    GSI1SK: ts,
  };
  const session = earlier ?? (await putOwnSession(deps, meta, run));
  if (session.status !== "provisioning") {
    return toSessionView(session);
  }

  await deps.queue.enqueue({
    kind: "adopt",
    sub: principal.sub,
    sessionId: id,
    commandId,
    kiroSessionId: args.kiroSessionId,
  });

  return toSessionView(session);
}

/**
 * The answer for a prompt the bridge took up (started, or failed there). A started prompt is
 * answered `running`, as the first call answered it when it accepted the prompt, whatever became of
 * the turn since: a turn that has ended since (it completed, or the session was deleted and the
 * delete ended it as failed) is read from the turn, as a client does with the id it is given. A
 * retry therefore answers the same for a live session and for a deleted one, and the answer does
 * not depend on how far the turn got before the retry came.
 */
function ownPromptView(
  sessionId: string,
  turnId: string,
  own: { status: string; failReason?: string | null },
): TurnView {
  return {
    id: turnId,
    sessionId,
    status: own.status === "failed" ? "failed" : "running",
    stopReason: own.status === "failed" ? (own.failReason ?? null) : null,
    startedAt: null,
    endedAt: null,
  };
}

/**
 * What became of the prompt a retried call's first run stored, for a session that is deleted: the
 * prompt is failed with `session_deleted` when it still waits (the delete does it too, and the first
 * ending stands), and the answer is its row. Null when the first run stored nothing.
 */
async function deletedOwnPromptView(
  deps: ServiceDeps,
  sessionId: string,
  turnId: string,
  source: FeedSource,
): Promise<TurnView | null> {
  let own = await deps.repo.getQueuedPrompt(sessionId, turnId);
  if (own && (own.status === "queued" || own.status === "delivered")) {
    await failQueuedPrompt(deps, sessionId, turnId, { reason: "session_deleted", source });
    own = (await deps.repo.getQueuedPrompt(sessionId, turnId)) ?? own;
  }
  return own ? ownPromptView(sessionId, turnId, own) : null;
}

/**
 * Send a prompt. `whenBusy` says what a busy session does with it. A session is busy while a turn
 * runs and while prompts are queued (they run first, in order):
 *
 *  - `reject`: refused here with a 409.
 *  - `queue`: the prompt is stored on the session's queue under the turn id returned, and runs as
 *    its own turn after the turn in front of it. It ends as a turn, or as a visible failure
 *    (`turn.failed` on the event log, `prompt.failed` on the change feed, `status: "failed"` in the
 *    `queue` of the session). It is never dropped silently.
 *  - `steer` (the default): a cloud session cannot take a prompt mid-turn, so a steer for a busy
 *    session is refused here like `reject` (409 over REST, a tool error over MCP, reason
 *    `steer_unsupported`, with a hint to use `queue`). Nothing is stored and the queue is not
 *    touched. On an idle session with an empty queue it is an ordinary prompt. If the session turns
 *    busy between this check and the bridge reading the command, the bridge keeps the prompt on
 *    the queue (it runs after the turn in front of it) rather than rejecting it.
 */
export async function sendPrompt(
  deps: ServiceDeps,
  principal: Principal,
  sessionId: string,
  args: { prompt: string; whenBusy: "steer" | "queue" | "reject" },
  opts: { source?: FeedSource; run?: IdempotentRun } = {},
): Promise<TurnView> {
  authorize(principal, "prompt", { createdBy: undefined });
  const ownTurnId = opts.run?.ids[0];
  let session: SessionMetaItem;
  try {
    session = await loadOwned(deps, principal, sessionId);
  } catch (err) {
    // A retry whose first run stored its prompt, and then the session was deleted: the answer is
    // what became of that prompt, not "not found", which would say that nothing happened.
    if (opts.run?.recovered && ownTurnId && err instanceof SessionNotFoundError) {
      const row = await deps.repo.getSession(sessionId);
      if (row?.createdBy === principal.sub) {
        const view = await deletedOwnPromptView(deps, sessionId, ownTurnId, opts.source ?? "rest");
        if (view) {
          return view;
        }
      }
    }
    throw err;
  }
  authorize(principal, "prompt", { createdBy: session.createdBy });

  // A retry of a run that died finds the prompt that run stored under the turn id the key kept.
  // It is not "queued prompts" in the way of the busy checks, and once the bridge took it up
  // (started, or failed there) there is nothing left to send.
  const own = ownTurnId ? await deps.repo.getQueuedPrompt(sessionId, ownTurnId) : null;
  if (ownTurnId && own && own.status !== "queued" && own.status !== "delivered") {
    return ownPromptView(sessionId, ownTurnId, own);
  }
  // A session that is being deleted takes no new prompt (DL-12). A prompt this key already stored
  // is not refused for the state it met since: it is failed with `session_deleted`, as a deleted
  // session's is, and the answer says so.
  if (isDeleting(session)) {
    if (ownTurnId && own) {
      const view = await deletedOwnPromptView(deps, sessionId, ownTurnId, opts.source ?? "rest");
      if (view) {
        return view;
      }
    }
    refuseWhenDeleting(session);
  }

  const queued = (await openQueuedPrompts(deps, sessionId)).filter((q) => q.id !== ownTurnId);
  const running = session.status === "running" || session.status === "awaiting_permission";
  const busy = running || queued.length > 0;
  // A prompt this key already accepted is not refused for the state it caused or met since.
  if (!own && busy && args.whenBusy === "reject") {
    throw new InvalidStateError(
      running
        ? "session is busy and whenBusy=reject"
        : "session has queued prompts and whenBusy=reject",
    );
  }
  if (!own && busy && args.whenBusy === "steer") {
    throw new InvalidStateError(
      `steer_unsupported: ${
        running ? "a turn is running" : "prompts are queued"
      } and a cloud session cannot take a steer; send the prompt with whenBusy "queue" to run it after ${
        running ? "the turn" : "them"
      }`,
      "steer_unsupported",
    );
  }

  // A manual prompt wins over a GitHub wake: bumping META's version makes a
  // drainInbox that read the session before this point lose its optimistic
  // lock (it then retries after this turn settles). Losing this CAS to another
  // writer is fine, since that writer bumped the version too. A session deleted since the read
  // answers `deleted` (or `missing`) and nothing was written: nothing is stored or sent, and the
  // caller is told what it is told for a session deleted before the call.
  try {
    const write = await deps.repo.updateSession(sessionId, session.version, {});
    if (write === "deleted" || write === "missing") {
      const view =
        opts.run?.recovered && ownTurnId
          ? await deletedOwnPromptView(deps, sessionId, ownTurnId, opts.source ?? "rest")
          : null;
      if (view) {
        return view;
      }
      throw new SessionNotFoundError(sessionId);
    }
  } catch (err) {
    if (!(err instanceof ConcurrentModificationError)) {
      throw err;
    }
  }

  const nextId = idSource(deps, opts.run);
  const turnId = nextId();
  const commandId = nextId();
  // The prompt is stored before the command is sent, so it is on the session's queue (and in
  // GET /v1/sessions/{id}) under the turn id this call returns. A "queue" prompt waits there for a
  // drain. A "steer" or "reject" prompt reaches here only for an idle session with nothing queued,
  // and is stored claimed for the command below, which starts it from that state (a drain's path).
  const claimed = args.whenBusy !== "queue";
  await deps.repo.putQueuedPrompt({
    sessionId,
    id: turnId,
    prompt: args.prompt,
    sentAs: args.whenBusy,
    claimed,
  });
  try {
    await deps.queue.enqueue({
      kind: "prompt",
      sub: principal.sub,
      sessionId,
      commandId,
      turnId,
      prompt: args.prompt,
      whenBusy: args.whenBusy,
      ...(claimed ? { queued: true as const } : {}),
    });
  } catch (err) {
    // The caller is told the call failed, so the prompt must not run later.
    await failQueuedPrompt(deps, sessionId, turnId, {
      reason: "not_sent",
      source: opts.source ?? "rest",
    }).catch(() => undefined);
    throw err;
  }

  return {
    id: turnId,
    sessionId,
    status: busy && args.whenBusy === "queue" ? "queued" : "running",
    stopReason: null,
    startedAt: null,
    endedAt: null,
  };
}

export async function steer(
  deps: ServiceDeps,
  principal: Principal,
  sessionId: string,
  content: string,
  run?: IdempotentRun,
): Promise<void> {
  const session = await loadOwnedForChange(deps, principal, sessionId);
  authorize(principal, "steer", { createdBy: session.createdBy });
  await deps.queue.enqueue({
    kind: "steer",
    sub: principal.sub,
    sessionId,
    commandId: idSource(deps, run)(),
    content,
  });
}

export async function cancelTurn(
  deps: ServiceDeps,
  principal: Principal,
  sessionId: string,
  run?: IdempotentRun,
): Promise<void> {
  const session = await loadOwnedForChange(deps, principal, sessionId);
  authorize(principal, "cancel", { createdBy: session.createdBy });
  await deps.queue.enqueue({
    kind: "cancel",
    sub: principal.sub,
    sessionId,
    commandId: idSource(deps, run)(),
  });
}

export async function answerPermission(
  deps: ServiceDeps,
  principal: Principal,
  sessionId: string,
  requestId: string,
  args: {
    optionId: string;
    consent?: { scope: string; resource: string; workspaceRoot: string };
  },
  run?: IdempotentRun,
): Promise<void> {
  const session = await loadOwnedForChange(deps, principal, sessionId);
  authorize(principal, "answerPermission", { createdBy: session.createdBy });

  const perm = await deps.repo.getPermission(sessionId, requestId);
  if (perm?.status !== "pending") {
    throw new InvalidStateError("permission request is not pending");
  }
  // Only agent-supplied optionIds are valid; never a synthesized option.
  const offered = perm.options.some(
    (o) =>
      typeof o === "object" &&
      o !== null &&
      (o as { optionId?: string }).optionId === args.optionId,
  );
  if (!offered) {
    throw new InvalidStateError(`optionId not offered: ${args.optionId}`);
  }

  await deps.queue.enqueue({
    kind: "answerPermission",
    sub: principal.sub,
    sessionId,
    commandId: idSource(deps, run)(),
    requestId,
    optionId: args.optionId,
    ...(args.consent ? { consent: args.consent } : {}),
  });
}

export async function setConfig(
  deps: ServiceDeps,
  principal: Principal,
  sessionId: string,
  args: { model?: string; effort?: string; mode?: string },
  run?: IdempotentRun,
): Promise<void> {
  const session = await loadOwnedForChange(deps, principal, sessionId);
  authorize(principal, "config", { createdBy: session.createdBy });
  await deps.queue.enqueue({
    kind: "setConfig",
    sub: principal.sub,
    sessionId,
    commandId: idSource(deps, run)(),
    ...(args.model ? { model: args.model } : {}),
    ...(args.effort ? { effort: args.effort } : {}),
    ...(args.mode ? { mode: args.mode } : {}),
  });
}

/**
 * Delete a session the caller owns, at once: the call does not wait for a turn (DL-1). In this
 * order (DL-2, ADR tdqj4fjt), so that a death between two steps leaves a state the bridge or a
 * retry with the same key finishes:
 *
 *  1. the delete command goes on the session's queue: it is the work, and from here on the delete
 *     happens. An error here is thrown; the queue may still have taken the command and lost only
 *     its answer, so the delete may or may not be under way.
 *  2. the mark (`deleteRequestedAt`) is written, so that every reader says `deleting` and nothing
 *     new starts (DL-4: once, never changed). What {@link Repository.markDeleteRequested} answers:
 *     `written` and `already` (a second delete leaves the first time) go on; `deleted` (the command
 *     ran before the mark) and `missing` (no row) are an accepted delete as well, since the session
 *     is gone or on its way and nothing is left to mark. `not_idle` and `later_turn` answer only to
 *     an automatic close's conditions, which this call does not pass. An error is thrown: the
 *     command is sent, so the delete happens, but without the mark it waits behind a followed turn
 *     as it did before this change, and the caller is not told that it is being deleted.
 *  3. the queued prompts are failed (`session_deleted`), visibly, now instead of when the command
 *     is carried out. An error here is logged and not thrown: the delete is accepted and visible,
 *     and the bridge fails whatever is still open when it carries the command out.
 *
 * What a caller can rely on: after any error the delete may or may not be under way, and the call
 * is to be sent again. A call that answered an error gives its key up, so the call sent again mints
 * a new command id and sends a second command; that harms nothing, since a delete that finds the
 * mark or the session deleted only finishes what is left. When the delete has been carried out by
 * then, the call answers "not found", which means that it is done, except when the text says that
 * the delete was not confirmed by Kiro (`unconfirmed`: the session may still exist). A retry whose first run died
 * (its key is taken over, with its command id) and finds the session deleted by this service is
 * done and answers success.
 */
export async function deleteSession(
  deps: ServiceDeps,
  principal: Principal,
  sessionId: string,
  opts: { source?: FeedSource; run?: IdempotentRun } = {},
): Promise<void> {
  let session: SessionMetaItem;
  try {
    session = await loadOwned(deps, principal, sessionId);
  } catch (err) {
    // A delete that a run which died had sent, and the bridge carried out, answers "not found" to
    // its retry. The retry's call is done: the session is gone, and deleted by this service.
    if (opts.run?.recovered && err instanceof SessionNotFoundError) {
      const row = await deps.repo.getSession(sessionId);
      // `unconfirmed` is ours as well: the delete was this service's, only Kiro never confirmed it
      // (ADR 25z69sk5). Only `external` is not.
      if (
        row?.status === "deleted" &&
        row.createdBy === principal.sub &&
        row.deletedReason !== "external"
      ) {
        return;
      }
    }
    throw err;
  }
  authorize(principal, "delete", { createdBy: session.createdBy });
  const source = opts.source ?? "rest";
  await deps.queue.enqueue({
    kind: "delete",
    sub: principal.sub,
    sessionId,
    commandId: idSource(deps, opts.run)(),
    ...(opts.source ? { source: opts.source } : {}),
  });
  let mark: Awaited<ReturnType<Repository["markDeleteRequested"]>>;
  try {
    mark = await deps.repo.markDeleteRequested(sessionId);
  } catch (err) {
    console.warn(
      JSON.stringify({
        level: "WARN",
        message: "delete_mark_not_written",
        sessionId,
        source,
        error: err instanceof Error ? { name: err.name, message: err.message } : String(err),
      }),
    );
    throw err;
  }
  switch (mark.result) {
    case "written":
    case "already":
    case "deleted":
    case "missing":
      break;
    case "not_idle":
    case "later_turn":
      // Only an automatic close's conditions give these answers, and none were passed.
      throw new Error(`the mark of session ${sessionId} was refused as ${mark.result}`);
    default: {
      // A new answer of the repository fails to compile here: read it before the delete answers.
      const unhandled: never = mark.result;
      return unhandled;
    }
  }
  try {
    await failOpenQueuedPrompts(deps, sessionId, { reason: "session_deleted", source });
  } catch (err) {
    console.warn(
      JSON.stringify({
        level: "WARN",
        message: "delete_prompts_not_failed",
        sessionId,
        source,
        error: err instanceof Error ? { name: err.name, message: err.message } : String(err),
      }),
    );
  }
}

export async function getSession(
  deps: ServiceDeps,
  principal: Principal,
  sessionId: string,
): Promise<SessionView> {
  authorize(principal, "read");
  const session = await loadOwned(deps, principal, sessionId);
  const [links, waits, queue] = await Promise.all([
    // The record is what a client reads to see the effect of its own link or unlink.
    deps.repo.queryLinks(sessionId, { consistent: true }),
    deps.repo.queryWaits(sessionId),
    deps.repo.listQueuedPrompts(sessionId),
  ]);
  return {
    ...toSessionView(session),
    links: links.map((l) => ({
      pr: l.pr,
      repo: l.repo,
      number: l.number,
      linkedBy: l.linkedBy,
      linkedAt: l.linkedAt,
      prState: l.prState,
      headSha: l.headSha,
    })),
    waits: waits.map(toWaitView),
    closesOnMerge: closesOnMerge(effectiveAutoClose(deps), links),
    // Every open prompt, and the latest ones that started or failed.
    queue: [
      ...queue
        .filter((q) => q.status === "started" || q.status === "failed")
        .slice(-QUEUE_VIEW_MAX),
      ...queue.filter((q) => q.status === "queued" || q.status === "delivered"),
    ]
      .sort((a, b) => a.queuedAt.localeCompare(b.queuedAt) || a.id.localeCompare(b.id))
      .map(toQueuedPromptView),
  };
}

/** The turn status a prompt on a session's queue reports: the turn it will run as, or why it will not. */
export function queuedPromptTurnStatus(item: Pick<QueuedPromptItem, "status">): TurnStatus {
  return item.status === "failed" ? "failed" : item.status === "started" ? "running" : "queued";
}

/** What a deleted session still says about a turn as stored: it failed, was refused or was cancelled. */
export const KEPT_WHEN_DELETED: ReadonlySet<TurnStatus> = new Set([
  "failed",
  "refused",
  "cancelled",
]);

/**
 * What a deleted session says of a turn, from the record the turn was read from. A turn that
 * had not ended (queued, running) or that completed is reported `failed` with `session_deleted`,
 * because its answer (the event log) is no longer readable; one that had failed, been refused or
 * been cancelled keeps what it says. `endedBeforeDelete` tells the reported turns apart:
 *
 * - `from: "turn"`, the turn has its own record: `true` when it had completed, `false` when it was
 *   still queued or running and the delete ended it. A turn row that the delete ended is `failed`
 *   with `session_deleted` already and counts as one that ran (`false`), whichever of the two
 *   endings came first: the first ending stands, so the stored status says which one it was. A
 *   failure for another reason, and `session_deleted_externally`, keep their words and get no field.
 * - `from: "queue"`, a prompt with a queue row and no turn record: it never ran, and has no field.
 *   A `started` row says its turn exists, so it ran (`false`); no such row has been seen without
 *   its turn record, because the row is marked started after the record is written.
 *
 * A session that reads live while its turn record already says `session_deleted` (the two reads
 * straddle the delete) gets `false` too: only the delete writes that reason.
 *
 * A turn record has no expiry. A queue row expires after `QUEUED_PROMPT_TTL_MS`, and is read
 * only while there is no turn record, so a prompt that never ran and has expired is not found.
 */
export function turnOfDeletedSession<
  T extends { status: TurnStatus; stopReason: string | null; endedBeforeDelete?: boolean },
>(view: T, from: "turn" | "queue", queueStatus?: QueuedPromptStatus, sessionDeleted = true): T {
  const failed = view.status === "failed" && view.stopReason === "session_deleted";
  if (!sessionDeleted) {
    // The session was read just before the delete landed and the turn just after: a turn record
    // that says session_deleted was ended by the delete, so it ran, whatever the session reads.
    return from === "turn" && failed ? { ...view, endedBeforeDelete: false } : view;
  }
  const reported = !KEPT_WHEN_DELETED.has(view.status);
  if (!reported && !failed) {
    return view;
  }
  const ran = from === "turn" || queueStatus === "started";
  if (!ran) {
    return reported ? { ...view, status: "failed", stopReason: "session_deleted" } : view;
  }
  return {
    ...view,
    status: "failed",
    stopReason: "session_deleted",
    endedBeforeDelete: view.status === "completed",
  };
}

/**
 * Where one turn stands, for a poller that holds a turn id (an MCP task). Reads the turn row, or
 * the prompt still on the session's queue when the turn has not started (or failed there, its
 * `stopReason` then one of session_deleted, session_failed, not_sent). `null` when the session is
 * not the caller's or the turn does not exist, the same answer for both, so existence never leaks.
 *
 * Unlike {@link getSession} this still answers for a deleted session the caller owned. What it
 * says of a turn then is {@link turnOfDeletedSession}: the status is `failed` with `stopReason`
 * "session_deleted" for a turn that was queued, running or completed, and `endedBeforeDelete` says
 * which of them it was. One that had failed, been refused or been cancelled keeps what it says.
 */
export async function getTurnState(
  deps: ServiceDeps,
  principal: Principal,
  sessionId: string,
  turnId: string,
): Promise<TurnView | null> {
  authorize(principal, "read");
  const session = await deps.repo.getSession(sessionId);
  if (!session || session.createdBy !== principal.sub) {
    return null;
  }
  const turn = await deps.repo.getTurn(sessionId, turnId);
  let state: TurnView | null = null;
  let queueStatus: QueuedPromptStatus | undefined;
  if (turn) {
    state = {
      id: turn.id,
      sessionId: turn.sessionId,
      status: turn.status,
      stopReason: turn.stopReason,
      startedAt: turn.startedAt,
      endedAt: turn.endedAt,
      trigger: turn.trigger
        ? { source: turn.trigger.source, deliveryIds: turn.trigger.deliveryIds }
        : { source: "user", deliveryIds: [] },
    };
  } else {
    const queued = await deps.repo.getQueuedPrompt(sessionId, turnId);
    if (queued) {
      queueStatus = queued.status;
      state = {
        id: queued.id,
        sessionId: queued.sessionId,
        status: queuedPromptTurnStatus(queued),
        stopReason: queued.failReason,
        startedAt: null,
        endedAt: queued.failedAt,
        trigger: { source: "user", deliveryIds: [] },
        sentAs: queued.sentAs ?? "queue",
      };
    }
  }
  return state
    ? turnOfDeletedSession(
        state,
        turn ? "turn" : "queue",
        queueStatus,
        session.status === "deleted",
      )
    : null;
}

/**
 * A session's status as its owner sees it, deleted included, for a poller that follows the
 * session's deletion (an MCP task). `null` when the session is missing or another user's, the same
 * answer for both, so existence never leaks. {@link getSession} hides a deleted session; this does
 * not, because "deleted" is the answer the poller waits for.
 */
export async function getSessionState(
  deps: ServiceDeps,
  principal: Principal,
  sessionId: string,
): Promise<{
  id: string;
  status: string;
  updatedAt: string;
  deletedReason?: "external" | "unconfirmed";
} | null> {
  authorize(principal, "read");
  const session = await deps.repo.getSession(sessionId);
  if (!session || session.createdBy !== principal.sub) {
    return null;
  }
  return {
    id: session.id,
    status: session.status,
    updatedAt: session.updatedAt,
    // Only for a deleted session, as the session views have it: the delete task says when Kiro did
    // not confirm its delete.
    ...(session.status === "deleted" && session.deletedReason
      ? { deletedReason: session.deletedReason }
      : {}),
  };
}

export async function listSessions(
  deps: ServiceDeps,
  principal: Principal,
  args: { limit: number; cursor?: string; status?: string },
): Promise<{ sessions: SessionView[]; cursor?: string }> {
  authorize(principal, "read");
  const { items, cursor } = await deps.repo.listSessionsByUser(principal.sub, {
    limit: args.limit,
    cursor: args.cursor,
  });
  let views = items.map(toSessionView);
  if (args.status) {
    views = views.filter((s) => s.status === args.status);
  }
  return { sessions: views, ...(cursor ? { cursor } : {}) };
}

/* -------------------------------------------------------------------------- */
/* Events long-poll                                                           */
/* -------------------------------------------------------------------------- */

/** Map a session status to the turnStatus reported alongside an events page. */
export function deriveTurnStatus(sessionStatus: string): string | null {
  switch (sessionStatus) {
    case "running":
    case "awaiting_permission":
    case "idle":
    case "provisioning":
      return sessionStatus;
    default:
      return null;
  }
}

/** One page of the event log plus the long-poll cursor state. */
export interface EventsPage {
  events: EventView[];
  nextCursor: number;
  turnStatus: string | null;
  /**
   * Present (and true) only while the session is being deleted: the delete is accepted and the
   * session is not `deleted` yet. A poll that began before the mark returns at once when it lands.
   */
  deleting?: true;
  /**
   * Present (and true) when events after this page are stored but held back: one before them took
   * its number and is not stored yet. Poll again with `nextCursor`; the held events come when the
   * missing one is stored, or when the event after it is EVENT_GAP_WAIT_MS old.
   */
  held?: true;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Read a session's events with seq > `after`, long-polling up to `wait`
 * seconds (clamped to {@link EVENTS_MAX_WAIT_SECONDS}) for the first one.
 *
 * Returns as soon as at least one event can be given. Otherwise it re-reads
 * every {@link EVENTS_POLL_INTERVAL_MS} until the deadline and then returns an
 * empty page with `nextCursor` unchanged. `wait` = 0 is a single read.
 *
 * An event can be stored after a later one (two writers take their numbers
 * and write afterwards), so a page stops before a gap in the numbers until
 * the event after the gap is EVENT_GAP_WAIT_MS old ({@link untilGap}, the rule
 * the session view's read uses): the cursor moves past an event only when it is
 * stored or will not come. Events behind a gap are not given yet, and the poll
 * treats them as nothing new: it keeps waiting at its usual pace, and answers
 * at its deadline with what it may give. The gap is looked for in every event
 * of the range, before `types` is applied.
 *
 * A read without `types` is one Query: its first page (at most 1 MB) is what
 * it gives. A read with `types` looks at the range page by page, because a page
 * of 1 MB may hold none of the types: it reads the next page when the one in
 * hand has no match and more is stored behind it, and stops at the first page
 * with a match (only that page's matches are given; the next poll gives the
 * rest), at the end of the log, at a gap that still waits (nothing behind it is
 * read), or after {@link EVENTS_MAX_PAGES_PER_POLL} pages in all. Each page is
 * dropped before the next is read. The first number of a page must follow the
 * last of the page before, which {@link untilGap} decides across the pages.
 *
 * Within one poll the place the looks have reached is remembered: every event up
 * to it was looked at, had no match, and the gap rule let it pass, so the next
 * look starts there and a log of many pages is not read again every second. A
 * number behind that place cannot appear later, by the same rule that moved the
 * cursor past it. When the page bound is reached without a match the poll answers
 * at once, with no events and `nextCursor` at that place: the cursor then moves
 * only because the events up to it were looked at and may be passed, and the next
 * poll goes on from there. At the deadline without a bound, `nextCursor` stays at
 * `after`.
 *
 * The session row is re-read on every iteration, so `turnStatus` is current
 * and a session deleted mid-wait surfaces as {@link SessionNotFoundError}. The delete mark does not
 * move the session's `version` and writes no event, so a poll would not learn of it before its
 * deadline: a poll that found no mark when it began answers as soon as it finds one, with what it
 * has (an empty page when nothing is new) and `deleting: true`. A poll that began on a marked
 * session waits as usual and says `deleting: true` in its answer: its caller was told already, and
 * the turn's end, which the delete writes, wakes it.
 * The poll keeps waiting whatever the session status is (an idle session can
 * still receive events from a prompt the bridge has not picked up yet).
 */
export async function readEvents(
  deps: ServiceDeps,
  principal: Principal,
  sessionId: string,
  args: { after: number; wait: number; types?: string[] },
): Promise<EventsPage> {
  authorize(principal, "read");
  const now = (): number => deps.now?.() ?? Date.now();
  const sleep = deps.sleep ?? defaultSleep;
  const waitMs = Math.min(Math.max(args.wait, 0), EVENTS_MAX_WAIT_SECONDS) * 1000;
  const deadline = now() + waitMs;
  // Bound the iterations too, so a clock that does not advance cannot spin forever.
  const maxSleeps = Math.ceil(waitMs / EVENTS_POLL_INTERVAL_MS);
  const types = args.types && args.types.length > 0 ? new Set(args.types) : null;
  // Every event up to `place` was looked at and passed; the next look starts after it.
  let place = args.after;
  let pagesRead = 0;
  let markedAtStart: boolean | undefined;

  for (let sleeps = 0; ; sleeps++) {
    const session = await loadOwned(deps, principal, sessionId);
    markedAtStart ??= isDeleting(session);
    const markLanded = !markedAtStart && isDeleting(session);
    let items: EventItem[] = [];
    let waiting = false;
    let bounded = false;
    for (;;) {
      // One Query of the whole range, whatever the types: the gap is looked for before they filter.
      const { items: stored, more } = await deps.repo.queryEventsPage(sessionId, place);
      pagesRead++;
      const settled = untilGap(stored, place + 1, now());
      waiting = settled.waiting;
      const matching = types ? settled.items.filter((e) => types.has(e.type)) : settled.items;
      if (matching.length > 0) {
        items = matching;
        break;
      }
      const last = settled.items[settled.items.length - 1];
      if (last) {
        place = last.seq;
      }
      // A gap that still waits or the end of the log stops here. (An unfiltered read never gets
      // this far with events in hand: its first page is its answer, and it is one Query.)
      if (waiting || !more || !last) {
        break;
      }
      if (pagesRead >= EVENTS_MAX_PAGES_PER_POLL) {
        bounded = true;
        break;
      }
    }
    const remaining = deadline - now();
    if (items.length > 0 || bounded || markLanded || remaining <= 0 || sleeps >= maxSleeps) {
      // Only what is given is read from S3.
      const events: EventView[] = await Promise.all(
        items.map(async (e) => ({
          seq: e.seq,
          sessionId,
          turnId: e.turnId,
          type: e.type,
          rawType: e.rawType,
          replay: e.replay,
          ts: e.ts,
          payload: await deps.repo.resolveEventPayload(e.payload),
        })),
      );
      const nextCursor =
        events.length > 0 ? events[events.length - 1].seq : bounded ? place : args.after;
      return {
        events,
        nextCursor,
        turnStatus: deriveTurnStatus(session.status),
        ...deletingField(session),
        ...(waiting ? { held: true as const } : {}),
      };
    }
    await sleep(Math.min(EVENTS_POLL_INTERVAL_MS, remaining));
  }
}
