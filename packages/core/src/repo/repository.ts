/**
 * DynamoDB single-table repository.
 *
 * The `DynamoDBDocumentClient` and `S3Client` are injected so tests can run
 * fully offline with mocks. Large prompts (>32 KB) and event payloads (>64 KB)
 * are spilled to S3 and stored as {@link S3Pointer}s. Event sequence numbers
 * are allocated from `META.eventSeq` via a conditional atomic update, giving a
 * durable, gap-free, cursor-orderable log.
 */

import { GetObjectCommand, PutObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import {
  DeleteCommand,
  type DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  TransactWriteCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  EVENT_TTL_DAYS,
  GITHUB_DELIVERY_TTL_MS,
  IDEMPOTENCY_RESERVATION_MS,
  IDEMPOTENCY_TTL_MS,
  INLINE_PAYLOAD_MAX_BYTES,
  INLINE_PROMPT_MAX_BYTES,
  OAUTH_CIMD_MAX_TTL_MS,
  OAUTH_CLIENT_RENEW_AFTER_MS,
  OAUTH_CLIENT_TTL_MS,
  OAUTH_CODE_TTL_MS,
  OAUTH_TX_TTL_MS,
  PERMISSION_TIMEOUT_MS,
  QUEUED_PROMPT_TTL_MS,
  WAKE_UNSENT_DELAYS_MS,
  WAKE_UNSENT_MAX_ATTEMPTS,
} from "../config.ts";
import {
  isLockedStatus,
  lockedAgainst,
  OPEN_TURN_STATUSES,
  type SessionStatus,
} from "../domain.ts";
import type { FeedPage, FeedSource, PromptFailReason, WakeCause } from "../schemas/feed.ts";
import { FeedConflictError, type FeedDraft, FeedWriter, type TransactOp } from "./feed.ts";
import {
  CAPS_SK,
  CONFIG_PK,
  clientPk,
  commandPk,
  EVENT_SK_MAX,
  eventSk,
  GH_BASE_TIP_SK,
  GH_LINK_OPEN_PREFIX,
  GH_LINK_SK,
  GH_UNMATCHED_PK,
  ghBaseTipPk,
  ghDeliveryPk,
  ghLinkGsi1Sk,
  ghPrPk,
  ghRepoGsi1Pk,
  ghWaitGsi1Pk,
  INBOX_PREFIX,
  idempotencyPk,
  META_SK,
  MODELS_SK,
  oauthCimdPk,
  oauthCodePk,
  oauthTxPk,
  permSk,
  QUEUED_PROMPT_PREFIX,
  queuedPromptSk,
  RESERVATION_SK,
  SESSION_LINK_PREFIX,
  SINGLETON_SK,
  SWEEP_LINK_PK,
  SWEEP_WAIT_PK,
  sessionLinkSk,
  sessionPk,
  sweepLinkSk,
  sweepWaitSk,
  ttlFromNow,
  turnSk,
  userGsi1Pk,
  WAIT_PREFIX,
  waitSk,
} from "./keys.ts";
import { firstChars, PROMPT_HEAD_CHARS } from "./text.ts";
import type {
  BaseTipItem,
  CapsItem,
  DeliveryItem,
  DeliveryStatus,
  EventItem,
  IdempotencyItem,
  IdempotencyReservationItem,
  InboxItem,
  LinkMethod,
  ModelsItem,
  OAuthCimdItem,
  OAuthCodeItem,
  OAuthTxItem,
  PermItem,
  PrLinkItem,
  PromptSentAs,
  PrState,
  PrWaitItem,
  QueuedPromptItem,
  QueuedPromptStatus,
  RegisteredClientItem,
  S3Pointer,
  SessionLinkItem,
  SessionMetaItem,
  TurnItem,
  TurnSendState,
  UnmatchedItem,
  WaitSource,
} from "./types.ts";
import { FRESH_KEY } from "./types.ts";

const EVENT_TTL_MS = EVENT_TTL_DAYS * 24 * 60 * 60 * 1000;

/** Raised when an optimistic-lock conditional write fails. */
/** An idle session the reconcile asks Kiro about. */
export interface IdleSessionRef {
  id: string;
  createdBy: string;
  kiroSessionId: string;
  updatedAt: string;
}

/** A session whose delete was accepted long ago and is not `deleted`: the reconcile sends the delete again. */
export interface MarkedSessionRef {
  id: string;
  createdBy: string;
  deleteRequestedAt: string;
}

/** What one scan of the table gives the scheduled reconcile ({@link Repository.listSessionsToReconcile}). */
export interface ReconcileScan {
  /** The idle sessions with a Kiro session to ask about, least recently updated first, at most the limit. */
  idle: IdleSessionRef[];
  /** Every marked session that is not `deleted` and whose mark is older than the cut-off, whatever its status. */
  lostDeletes: MarkedSessionRef[];
}

/** The idempotency key a call holds: what a write needs to record its effect on the reservation. */
export interface IdempotencyHold {
  sub: string;
  key: string;
  /** The random token of the call that holds the key (see {@link Repository.reserveIdempotency}). */
  owner: string;
}

/**
 * What a write records on the call's reservation, in the same transaction as the write: the
 * answer the call gives. A retry that takes the reservation over reads it back (`effect`), and
 * knows the write is its own.
 */
export interface EffectMark<Made = never> {
  hold: IdempotencyHold;
  /** The answer as a record, or built from the row the write makes (its time is only known there). */
  effect: Record<string, unknown> | ((made: Made) => Record<string, unknown>);
}

/** A mark whose effect is known, for {@link Repository.transactMarked}. */
const resolveMark = <Made>(
  mark: EffectMark<Made> | undefined,
  made: Made,
): EffectMark | undefined =>
  mark && {
    hold: mark.hold,
    effect: typeof mark.effect === "function" ? mark.effect(made) : mark.effect,
  };

/** A call's write found its reservation gone: a retry took the key over. Nothing was written. */
export class IdempotencyKeyLostError extends Error {
  constructor() {
    super("the idempotency key was taken over by a retry; nothing was written");
    this.name = "IdempotencyKeyLostError";
  }
}

export class ConcurrentModificationError extends Error {
  constructor(message = "concurrent modification") {
    super(message);
    this.name = "ConcurrentModificationError";
  }
}

/**
 * What a write of a session's META did. A write that is refused because the session is `deleted`
 * or being deleted is not a conflict: nothing was written, retrying cannot help, and it throws
 * nothing.
 *
 *  - `written`: the patch is stored.
 *  - `missing`: there is no such session.
 *  - `deleted`: the session's status is locked (see `LOCKED_SESSION_STATUSES`), so nothing was written.
 *  - `deleting`: the patch gives `activeTurnId` a value and the session carries `deleteRequestedAt`:
 *    no turn starts after an accepted delete, so nothing was written. Only such a patch is refused
 *    for the mark; a write that clears `activeTurnId` and any other write pass. A caller that is
 *    about to start a turn must not read this as `written`.
 */
export type SessionWrite = "written" | "missing" | "deleted" | "deleting";

/**
 * What {@link Repository.markDeleteRequested} did. A refusal is told in this order (the first that
 * holds is the answer), so that a marked session is closed whatever its turn did:
 *
 *  - `written`: this call wrote the mark.
 *  - `missing`: there is no such session.
 *  - `already`: the mark was there, and the first time stands. Also a deleted session that carries it.
 *  - `deleted`: the session is deleted (status locked), so nothing was written.
 *  - `not_idle`: the call asked for an idle session ({@link CloseConditions}) and the session is not:
 *    a turn runs or starts. The answer carries the status that was found.
 *  - `later_turn`: the call named the turn it was decided after and the session's last turn is
 *    another one. A record without `lastTurnId` matches.
 */
export type DeleteMarkResult =
  "written" | "already" | "deleted" | "missing" | "not_idle" | "later_turn";

/**
 * The extra conditions of a mark that an automatic close writes (task 1.5, design 5.4): they are
 * conditions of the write itself, so that no turn can start between the look and the mark.
 */
export interface CloseConditions {
  /**
   * The turn the close was decided after (the turn of the message that asked for the decision). The
   * mark is written only while it is still the session's last turn, or the record names none (a
   * record without `lastTurnId` matches). Absent: any turn matches, as for a close that was on its
   * way before the field existed.
   */
  afterTurnId?: string | undefined;
}

/** The statuses in which no turn runs and none is about to: the session may be closed. */
export const CLOSABLE_STATUSES: readonly SessionStatus[] = ["idle", "failed"];

/** The answer of {@link Repository.markDeleteRequested}: what it did, and the time that is stored. */
export interface DeleteMark {
  result: DeleteMarkResult;
  /** The stored `deleteRequestedAt`: the time this call wrote, or the one found. Null when there is none. */
  deleteRequestedAt: string | null;
  /** With `not_idle`: the session's status as it was found. */
  status?: SessionStatus;
  /** With `later_turn`: the session's last turn as it was found; absent when it records none. */
  lastTurnId?: string;
}

/**
 * What {@link Repository.markCloseOwed} did.
 *
 *  - `written`: `closeAfterQueue` is set, and the session was unmarked and (when asked) still in the
 *    status the caller saw.
 *  - `marked`: the session carries the mark, so nothing was written: the close goes on as a delete.
 *  - `deleted`, `missing`: nothing to put off.
 *  - `moved`: the session is no longer in the status the caller saw (the turn it waited for has
 *    ended): the caller looks again.
 */
export type CloseOwedResult = "written" | "marked" | "deleted" | "missing" | "moved";

/**
 * The fields of a session's META a patch may set. `deleteRequestedAt` and `lastTurnId` are not
 * among them: the repository writes each itself ({@link Repository.markDeleteRequested}, and the
 * write that gives `activeTurnId` a value), and a patch that carries one is refused when it runs.
 */
export type SessionPatchFields = Partial<
  Omit<
    SessionMetaItem,
    "PK" | "SK" | "id" | "version" | "deleteRequestedAt" | "lastTurnId" | "closeAfterTurnId"
  >
>;

/** How often a write of a queued prompt's status is sent again when it meets a transaction on the prompt. */
const QUEUED_PROMPT_CONFLICT_ATTEMPTS = 4;

/** How often a refused mark is written again when the reason for the refusal is gone when it is looked for. */
const CLOSE_MARK_ATTEMPTS = 3;

/** The fields only the repository writes. */
const REPOSITORY_ONLY_FIELDS = ["deleteRequestedAt", "lastTurnId", "closeAfterTurnId"] as const;

/** Refuse (loudly: it is a programming error) a patch or an item that carries a field of {@link REPOSITORY_ONLY_FIELDS}. */
function assertNoRepositoryOnlyFields(what: string, fields: object): void {
  for (const name of REPOSITORY_ONLY_FIELDS) {
    if (Object.hasOwn(fields, name)) {
      throw new Error(`${what} may not carry ${name}: the repository writes it itself`);
    }
  }
}

/** The outcome of {@link Repository.patchSession}, with the item the patch was based on. */
export interface SessionPatch {
  result: SessionWrite;
  /**
   * The item as it was read (null when the session is missing). When `result` is `deleted` and the
   * delete landed after the read, this still shows the status it had then.
   */
  before: SessionMetaItem | null;
}

/**
 * What {@link Repository.finishTurn} did to a turn row.
 *
 *  - `ended`: this call ended it.
 *  - `already_ended`: it had ended before; the first ending stands and nothing was written.
 *  - `missing`: there is no such turn.
 */
export type TurnEnd = "ended" | "already_ended" | "missing";

/**
 * What {@link Repository.endUnsentTurn} did. As {@link TurnEnd}, and `sent` when the row is open
 * but does not say `not_sent` (the worker marked it `sending`, or it is a row of the version
 * before the mark): Kiro may have the prompt, so nothing was written.
 */
export type UnsentTurnEnd = TurnEnd | "sent";

/** What {@link Repository.markPromptSending} did: `ended` and `missing` leave nothing to send. */
export type PromptMark = "marked" | "ended" | "missing";

/** What a turn row says about its prompt ({@link Repository.getTurnSend}). */
export interface TurnSend {
  status: TurnItem["status"];
  stopReason: string | null;
  sendState?: TurnSendState;
  turnOrdinal?: number;
  sendingAt?: string;
}

export interface RepositoryDeps {
  ddb: DynamoDBDocumentClient;
  s3: S3Client;
  tableName: string;
  bucketName: string;
  /** Injectable clock for deterministic TTLs/timestamps in tests. */
  now?: () => number;
}

/** A PR whose base branch can still move under it: open, or not known yet (a manual link). */
function isOpenState(state: PrState): boolean {
  return state === "open" || state === "unknown";
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

function isS3Pointer(value: unknown): value is S3Pointer {
  return typeof value === "object" && value !== null && (value as S3Pointer).s3 === true;
}

/** Why a session is woken, by the kind of wake item. */
function wakeCauseOf(kind: string): WakeCause {
  if (kind === "pr_conflict" || kind === "pr_behind") {
    return "conflict";
  }
  return kind.startsWith("pr_wait_") ? "wait" : "linked_pr_event";
}

/** A wake event for an inbox item. The prompt and the data of the item never go into it. */
function wakeDraft(
  item: InboxItem,
  type: "wake.queued" | "wake.delivered" | "wake.released" | "wake.dropped",
  extra: Record<string, unknown>,
): FeedDraft {
  return {
    sessionId: item.sessionId,
    pr: item.key,
    type,
    source: item.origin ?? "webhook",
    payload: { itemId: item.id, kind: item.kind, cause: wakeCauseOf(item.kind), ...extra },
  };
}

export class Repository {
  private readonly ddb: DynamoDBDocumentClient;
  private readonly s3: S3Client;
  private readonly table: string;
  private readonly bucket: string;
  private readonly now: () => number;
  private readonly feed: FeedWriter;

  constructor(deps: RepositoryDeps) {
    this.ddb = deps.ddb;
    this.s3 = deps.s3;
    this.table = deps.tableName;
    this.bucket = deps.bucketName;
    this.now = deps.now ?? (() => Date.now());
    this.feed = new FeedWriter(deps.ddb, deps.tableName, this.now);
  }

  /**
   * The account a session's feed events go to: the owner of the session. Null when the session no
   * longer exists, in which case the change is made without an event (nobody could read it).
   */
  private async ownerOf(sessionId: string): Promise<string | null> {
    return (await this.getSession(sessionId))?.createdBy ?? null;
  }

  /**
   * {@link FeedWriter.transact} with the call's effect recorded on its reservation in the same
   * transaction (when it holds a key). The record is conditional on the call's token, so a call
   * whose key a retry took over writes nothing and gets {@link IdempotencyKeyLostError}. DynamoDB
   * cancels the transaction when another caller's write to the reservation is in flight (the
   * retry polling the key); nothing was written then either, so it is tried again.
   */
  private async transactMarked(
    owner: string | null,
    ops: TransactOp[],
    drafts: readonly FeedDraft[],
    markIn: EffectMark | undefined,
  ): Promise<void> {
    const mark = markIn as { hold: IdempotencyHold; effect: Record<string, unknown> } | undefined;
    if (!mark) {
      await this.feed.transact(owner, ops, drafts);
      return;
    }
    const marked: TransactOp[] = [
      ...ops,
      {
        Update: {
          TableName: this.table,
          Key: { PK: idempotencyPk(mark.hold.sub, mark.hold.key), SK: RESERVATION_SK },
          UpdateExpression: "SET #effect = :effect",
          ConditionExpression: "#owner = :owner",
          ExpressionAttributeNames: { "#effect": "effect", "#owner": "owner" },
          ExpressionAttributeValues: { ":effect": mark.effect, ":owner": mark.hold.owner },
        },
      },
    ];
    // The reservation's record is one operation of the transaction like the others: a conflict on
    // it (the holder's own completion of another call on the key, say) is tried again by
    // `feed.transact`, within its 12 attempts. A loop here used to try it 4 times more, from when
    // `feed.transact` tried only a conflict on the feed's counter again; two loops made a conflict
    // that never ends cost 48 transactions and seconds of pauses in a function that ends after 29.
    try {
      await this.feed.transact(owner, marked, drafts);
    } catch (err) {
      if (err instanceof FeedConflictError && err.index === ops.length) {
        throw new IdempotencyKeyLostError();
      }
      throw err;
    }
  }

  /** The owner's change feed after `after`, oldest first. */
  async readFeed(owner: string, after: number, limit: number): Promise<FeedPage> {
    return this.feed.read(owner, after, limit);
  }

  private nowIso(): string {
    return new Date(this.now()).toISOString();
  }

  /* ----------------------------- S3 spillover ---------------------------- */

  private async spill(prefix: string, value: unknown, maxInline: number): Promise<unknown> {
    const serialized = typeof value === "string" ? value : JSON.stringify(value);
    const bytes = byteLength(serialized);
    if (bytes <= maxInline) {
      return value;
    }
    const key = `${prefix}/${this.now()}-${Math.random().toString(36).slice(2)}.json`;
    await this.s3.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: serialized }));
    const pointer: S3Pointer = { s3: true, bucket: this.bucket, key, bytes };
    return pointer;
  }

  /** `promptHead` for a prompt that was spilled to S3 (nothing when it is kept inline). */
  private headOf(stored: unknown, text: string): { promptHead?: string } {
    return isS3Pointer(stored) ? { promptHead: firstChars(text) } : {};
  }

  /**
   * The first characters of a stored prompt: what the row says when it is inline or has a
   * `promptHead`, else a read of the start of the S3 object (a row from before `promptHead`).
   */
  async promptStart(row: { prompt: string | S3Pointer; promptHead?: string }): Promise<string> {
    if (!isS3Pointer(row.prompt)) {
      return firstChars(row.prompt);
    }
    if (row.promptHead !== undefined) {
      return row.promptHead;
    }
    const res = await this.s3.send(
      new GetObjectCommand({
        Bucket: row.prompt.bucket,
        Key: row.prompt.key,
        // 200 characters are at most 800 bytes of UTF-8.
        Range: `bytes=0-${PROMPT_HEAD_CHARS * 4 - 1}`,
      }),
    );
    // A range can end inside a character: the decoder leaves U+FFFD there, which is dropped.
    const body = (await res.Body?.transformToString()) ?? "";
    return firstChars(body.replace(/\uFFFD+$/u, ""));
  }

  private async resolve(value: unknown): Promise<unknown> {
    if (!isS3Pointer(value)) {
      return value;
    }
    const res = await this.s3.send(new GetObjectCommand({ Bucket: value.bucket, Key: value.key }));
    const body = await res.Body?.transformToString();
    if (body === undefined) {
      return null;
    }
    try {
      return JSON.parse(body);
    } catch {
      return body;
    }
  }

  /* ------------------------------ Sessions ------------------------------- */

  /**
   * Create a session's META. A new session is never marked and has no earlier turn, so an item that
   * carries `deleteRequestedAt` or `lastTurnId` is refused; one that is created with an
   * `activeTurnId` gets it as its `lastTurnId` too, as every write that gives the field a value does.
   */
  async putSession(
    item: Omit<SessionMetaItem, "deleteRequestedAt" | "lastTurnId" | "closeAfterTurnId">,
  ): Promise<void> {
    assertNoRepositoryOnlyFields("a new session", item);
    await this.ddb.send(
      new PutCommand({
        TableName: this.table,
        Item: item.activeTurnId ? { ...item, lastTurnId: item.activeTurnId } : item,
        ConditionExpression: "attribute_not_exists(PK)",
      }),
    );
  }

  /**
   * The session, strongly consistent: the bridge reads it right after the API wrote it, and takes
   * the login whose Kiro key it uses from it.
   */
  async getSession(id: string): Promise<SessionMetaItem | null> {
    const res = await this.ddb.send(
      new GetCommand({
        TableName: this.table,
        Key: { PK: sessionPk(id), SK: META_SK },
        ConsistentRead: true,
      }),
    );
    return (res.Item as SessionMetaItem | undefined) ?? null;
  }

  /**
   * Patch a session META item with optimistic locking. `expectedVersion` must
   * match the stored `version`; on success `version` is incremented and
   * `updatedAt`/`GSI1SK` are refreshed.
   *
   * A session whose status is locked (`deleted`: see `LOCKED_SESSION_STATUSES`) takes no write at
   * all, one that changes its status or not. The condition is on the stored status, so it holds
   * for a caller that read the session before the delete as well as for one that read it after,
   * and no caller can forget it. A write that is refused for that is not a conflict: it returns
   * `deleted` and throws nothing. A version that moved throws {@link ConcurrentModificationError}.
   *
   * A patch that gives `activeTurnId` a value starts a turn. It is written with the condition that
   * the session carries no `deleteRequestedAt`, in the same UpdateItem, and with `lastTurnId` set
   * to that turn; refused for the mark it returns `deleting` and throws nothing. A patch that
   * clears `activeTurnId`, and any other patch, is not refused for the mark. The patch cannot carry
   * `deleteRequestedAt` or `lastTurnId` (see {@link SessionPatchFields}): it throws when it does.
   */
  async updateSession(
    id: string,
    expectedVersion: number,
    patch: SessionPatchFields,
  ): Promise<SessionWrite> {
    assertNoRepositoryOnlyFields("a session patch", patch);
    const updatedAt = this.nowIso();
    const sets: string[] = [
      "#version = #version + :one",
      "updatedAt = :updatedAt",
      "GSI1SK = :updatedAt",
    ];
    const names: Record<string, string> = { "#version": "version" };
    const values: Record<string, unknown> = {
      ":one": 1,
      ":updatedAt": updatedAt,
      ":expected": expectedVersion,
    };
    for (const [key, val] of Object.entries(patch)) {
      names[`#${key}`] = key;
      values[`:${key}`] = val;
      sets.push(`#${key} = :${key}`);
    }
    const conditions = ["#version = :expected"];
    lockedAgainst(patch.status).forEach((locked, i) => {
      names["#status"] = "status";
      values[`:locked${i}`] = locked;
      conditions.push(`#status <> :locked${i}`);
    });
    const startsTurn = typeof patch.activeTurnId === "string";
    if (startsTurn) {
      // The turn that starts is the session's last, in the same write; and none starts in a marked
      // session. A missing attribute satisfies attribute_not_exists, so a record from before the
      // mark takes the write.
      names["#lastTurnId"] = "lastTurnId";
      names["#deleteRequestedAt"] = "deleteRequestedAt";
      values[":lastTurnId"] = patch.activeTurnId;
      sets.push("#lastTurnId = :lastTurnId");
      conditions.push("attribute_not_exists(#deleteRequestedAt)");
    }
    try {
      await this.ddb.send(
        new UpdateCommand({
          TableName: this.table,
          Key: { PK: sessionPk(id), SK: META_SK },
          UpdateExpression: `SET ${sets.join(", ")}`,
          ConditionExpression: conditions.join(" AND "),
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: values,
        }),
      );
      return "written";
    } catch (err) {
      if ((err as { name?: string }).name !== "ConditionalCheckFailedException") {
        throw err;
      }
    }
    // Refused: tell a version that moved from a session that is gone, locked or marked. A locked
    // status is never left and the mark is never cleared, so reading them now is as good as having
    // seen them at the write. A turn that starts in a session that is marked now is refused
    // whichever condition failed first: the version it holds would not have saved it.
    const now = await this.getSession(id);
    if (!now) {
      return "missing";
    }
    if (isLockedStatus(now.status)) {
      return "deleted";
    }
    if (startsTurn && now.deleteRequestedAt !== undefined) {
      return "deleting";
    }
    throw new ConcurrentModificationError();
  }

  /**
   * Mark a session as being deleted: write `deleteRequestedAt` (now) unless it is there, and say
   * what happened ({@link DeleteMark}), with the time that is stored. Written once: a second call
   * leaves the first time and answers `already` with it; a deleted session refuses it (`deleted`),
   * and a session that is not there answers `missing` and is not created.
   *
   * The write is conditional on the item and on the mark alone, not on `version`, and it does not
   * touch `version`: it cannot lose to a writer of another field, and no writer that holds a
   * version loses to it. A worker that read the session before the mark and starts a turn is
   * stopped by the condition on its own write (`deleting`), not by a version. `updatedAt` stays as
   * it was: the mark is not a change of the session's own state, and the bridge's readers of it
   * (the worker that follows a turn, and the delete command) look at the item, not at the time.
   *
   * An automatic close passes `close` (task 1.5, design 5.4): the mark is then also conditional on
   * the status being one in which no turn runs ({@link CLOSABLE_STATUSES}) and on `lastTurnId`
   * being the turn the close was decided after. Both are conditions of this write, so a turn that
   * starts a moment before it (its own write gives `activeTurnId`, and `lastTurnId`, to a session
   * that has no mark yet) is seen by it, and one that starts after it is refused as `deleting`.
   * A refusal is told in the order of {@link DeleteMarkResult}: marked, deleted, not idle, later
   * turn. A refusal whose reason is gone by the time it is looked for (the turn ended in that
   * moment) is written again, a few times; an error is not a refusal and is thrown.
   */
  async markDeleteRequested(id: string, close?: CloseConditions): Promise<DeleteMark> {
    for (let attempt = 0; attempt < CLOSE_MARK_ATTEMPTS; attempt++) {
      const at = this.nowIso();
      const names: Record<string, string> = { "#deleteRequestedAt": "deleteRequestedAt" };
      const values: Record<string, unknown> = { ":at": at };
      const conditions = ["attribute_exists(PK)", "attribute_not_exists(#deleteRequestedAt)"];
      lockedAgainst(undefined).forEach((locked, i) => {
        names["#status"] = "status";
        values[`:locked${i}`] = locked;
        conditions.push(`#status <> :locked${i}`);
      });
      if (close) {
        names["#status"] = "status";
        CLOSABLE_STATUSES.forEach((ok, i) => {
          values[`:closable${i}`] = ok;
        });
        conditions.push(
          `#status IN (${CLOSABLE_STATUSES.map((_, i) => `:closable${i}`).join(", ")})`,
        );
        if (close.afterTurnId !== undefined) {
          // A record without `lastTurnId` matches (design 5.4): it has not recorded a turn that
          // began since. A turn that starts later writes it, and then it must be this one.
          names["#lastTurnId"] = "lastTurnId";
          values[":afterTurnId"] = close.afterTurnId;
          conditions.push("(attribute_not_exists(#lastTurnId) OR #lastTurnId = :afterTurnId)");
        }
      }
      try {
        await this.ddb.send(
          new UpdateCommand({
            TableName: this.table,
            Key: { PK: sessionPk(id), SK: META_SK },
            UpdateExpression: "SET #deleteRequestedAt = :at",
            ConditionExpression: conditions.join(" AND "),
            ExpressionAttributeNames: names,
            ExpressionAttributeValues: values,
          }),
        );
        return { result: "written", deleteRequestedAt: at };
      } catch (err) {
        if ((err as { name?: string }).name !== "ConditionalCheckFailedException") {
          throw err;
        }
      }
      // Refused: say why. A deleted session is never left and the mark is never cleared, so
      // reading them now is as good as having seen them at the write. A status or a last turn may
      // have moved since: then no reason holds, and the write goes again.
      const now = await this.getSession(id);
      if (!now) {
        return { result: "missing", deleteRequestedAt: null };
      }
      if (now.deleteRequestedAt !== undefined) {
        return { result: "already", deleteRequestedAt: now.deleteRequestedAt };
      }
      if (isLockedStatus(now.status)) {
        return { result: "deleted", deleteRequestedAt: null };
      }
      if (close) {
        if (!CLOSABLE_STATUSES.includes(now.status)) {
          return { result: "not_idle", deleteRequestedAt: null, status: now.status };
        }
        if (
          close.afterTurnId !== undefined &&
          now.lastTurnId !== undefined &&
          now.lastTurnId !== close.afterTurnId
        ) {
          return {
            result: "later_turn",
            deleteRequestedAt: null,
            ...(now.lastTurnId !== undefined ? { lastTurnId: now.lastTurnId } : {}),
          };
        }
      }
    }
    throw new Error(`the mark of session ${id} was refused for a reason the session does not show`);
  }

  /**
   * Record that an automatic close is owed (`closeAfterQueue`), for a close that was not carried
   * out because a turn runs or a prompt is queued, and say what happened ({@link CloseOwedResult}).
   *
   * One conditional UpdateItem on the item, not a read and a version check, because the mark does
   * not change `version`: it is refused when the session carries the mark (`marked`: the close
   * goes on as a delete, and no flag that nothing reads is left behind), when it is deleted, and
   * when `whileStatus` is given and the session is no longer in it (`moved`: the turn that was
   * waited for has ended, and the caller looks again). A write that is accepted while the session
   * is still in `whileStatus` is therefore before the status write that ends the turn, so the
   * settle that follows it reads the flag.
   */
  async markCloseOwed(
    id: string,
    opts: { whileStatus?: SessionStatus; sinceTurnId?: string | undefined } = {},
  ): Promise<CloseOwedResult> {
    const names: Record<string, string> = {
      "#closeAfterQueue": "closeAfterQueue",
      "#deleteRequestedAt": "deleteRequestedAt",
    };
    const values: Record<string, unknown> = { ":owed": true };
    if (opts.sinceTurnId !== undefined) {
      names["#closeAfterTurnId"] = "closeAfterTurnId";
      values[":since"] = opts.sinceTurnId;
    }
    const conditions = ["attribute_exists(PK)", "attribute_not_exists(#deleteRequestedAt)"];
    lockedAgainst(undefined).forEach((locked, i) => {
      names["#status"] = "status";
      values[`:locked${i}`] = locked;
      conditions.push(`#status <> :locked${i}`);
    });
    if (opts.whileStatus !== undefined) {
      names["#status"] = "status";
      values[":while"] = opts.whileStatus;
      conditions.push("#status = :while");
    }
    try {
      await this.ddb.send(
        new UpdateCommand({
          TableName: this.table,
          Key: { PK: sessionPk(id), SK: META_SK },
          UpdateExpression:
            opts.sinceTurnId !== undefined
              ? "SET #closeAfterQueue = :owed, #closeAfterTurnId = if_not_exists(#closeAfterTurnId, :since)"
              : "SET #closeAfterQueue = :owed",
          ConditionExpression: conditions.join(" AND "),
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: values,
        }),
      );
      return "written";
    } catch (err) {
      if ((err as { name?: string }).name !== "ConditionalCheckFailedException") {
        throw err;
      }
    }
    const now = await this.getSession(id);
    if (!now) {
      return "missing";
    }
    if (now.deleteRequestedAt !== undefined) {
      return "marked";
    }
    if (isLockedStatus(now.status)) {
      return "deleted";
    }
    return "moved";
  }

  /**
   * Clear an owed close (`closeAfterQueue`) because it is due, and say what it held: `written` with
   * the turn it was decided after (`sinceTurnId`, absent on a flag from before the field) and
   * whether the flag was set, or `deleted` / `missing`. One conditional UpdateItem that returns the
   * item it wrote over (`ALL_OLD`), so the turn that is read is the one that is cleared, also when
   * a second close is put off in between. The flag and the turn go together.
   */
  async takeOwedClose(id: string): Promise<{
    result: "written" | "deleted" | "missing";
    wasOwed: boolean;
    sinceTurnId?: string;
  }> {
    const names: Record<string, string> = {
      "#closeAfterQueue": "closeAfterQueue",
      "#closeAfterTurnId": "closeAfterTurnId",
    };
    const values: Record<string, unknown> = { ":no": false };
    const conditions = ["attribute_exists(PK)"];
    lockedAgainst(undefined).forEach((locked, i) => {
      names["#status"] = "status";
      values[`:locked${i}`] = locked;
      conditions.push(`#status <> :locked${i}`);
    });
    try {
      const res = await this.ddb.send(
        new UpdateCommand({
          TableName: this.table,
          Key: { PK: sessionPk(id), SK: META_SK },
          UpdateExpression: "SET #closeAfterQueue = :no REMOVE #closeAfterTurnId",
          ConditionExpression: conditions.join(" AND "),
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: values,
          ReturnValues: "ALL_OLD",
        }),
      );
      const old = res.Attributes as SessionMetaItem | undefined;
      return {
        result: "written",
        wasOwed: old?.closeAfterQueue === true,
        ...(old?.closeAfterTurnId !== undefined ? { sinceTurnId: old.closeAfterTurnId } : {}),
      };
    } catch (err) {
      if ((err as { name?: string }).name !== "ConditionalCheckFailedException") {
        throw err;
      }
    }
    const now = await this.getSession(id);
    return { result: now ? "deleted" : "missing", wasOwed: false };
  }

  /**
   * Read-modify-write a session META, retrying when another writer bumps the
   * version in between (a manual prompt or a wake drain touches it too).
   * Says whether the patch was written, the session is missing, it is deleted, or it is being
   * deleted and the patch starts a turn (and so was left as it is); see {@link SessionWrite}.
   */
  async patchSession(
    id: string,
    patchOrFn: SessionPatchFields | ((item: SessionMetaItem) => SessionPatchFields),
    attempts = 5,
  ): Promise<SessionPatch> {
    for (let i = 0; i < attempts; i++) {
      const item = await this.getSession(id);
      if (!item) {
        return { result: "missing", before: null };
      }
      // A patch that depends on the item is made from the item the version check covers.
      const patch = typeof patchOrFn === "function" ? patchOrFn(item) : patchOrFn;
      if (lockedAgainst(patch.status).includes(item.status)) {
        return { result: "deleted", before: item };
      }
      if (typeof patch.activeTurnId === "string" && item.deleteRequestedAt !== undefined) {
        // Marked before the read: no turn starts. A mark that lands after it is caught by the
        // condition of the write itself (`updateSession`).
        return { result: "deleting", before: item };
      }
      try {
        return { result: await this.updateSession(id, item.version, patch), before: item };
      } catch (err) {
        if (!(err instanceof ConcurrentModificationError)) {
          throw err;
        }
      }
    }
    throw new ConcurrentModificationError(`session ${id} kept changing while patching`);
  }

  /**
   * What the scheduled reconcile works on, from one paged Scan of the table that keeps only session
   * META items (there is no index of sessions by status). The filter runs in DynamoDB, so what
   * comes back is small; the Scan still reads the table, which is why it runs every few hours and
   * not more often. It reads the same pages for both lists: the second list adds no read.
   *
   *  - `idle`: the idle sessions that have a Kiro session to ask about, across accounts, least
   *    recently updated first (at most `limit`).
   *  - `lostDeletes`: every session that is not `deleted` and whose `deleteRequestedAt` is before
   *    `markedBefore` (an ISO time), whatever its status and outside `limit` (DL-21, design 5.1):
   *    its delete command was lost, since a delete is tried for less time than that (5.5). Such a
   *    session is not in `idle`: the delete takes it, and a `session/load` of it would ask Kiro
   *    for a session that is on its way out.
   */
  async listSessionsToReconcile(limit: number, markedBefore: string): Promise<ReconcileScan> {
    const idle: IdleSessionRef[] = [];
    const lostDeletes: MarkedSessionRef[] = [];
    let start: Record<string, unknown> | undefined;
    do {
      const res = await this.ddb.send(
        new ScanCommand({
          TableName: this.table,
          FilterExpression:
            "SK = :meta AND ((#status = :idle AND attribute_exists(kiroSessionId)) OR " +
            "(#status <> :deleted AND deleteRequestedAt < :before))",
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: {
            ":meta": META_SK,
            ":idle": "idle",
            ":deleted": "deleted",
            ":before": markedBefore,
          },
          ProjectionExpression:
            "id, createdBy, #status, kiroSessionId, updatedAt, deleteRequestedAt, SK",
          ExclusiveStartKey: start,
        }),
      );
      for (const raw of res.Items ?? []) {
        const item = raw as Partial<SessionMetaItem>;
        if (
          item.SK !== META_SK ||
          typeof item.id !== "string" ||
          typeof item.createdBy !== "string" ||
          item.status === "deleted"
        ) {
          continue;
        }
        if (typeof item.deleteRequestedAt === "string" && item.deleteRequestedAt < markedBefore) {
          lostDeletes.push({
            id: item.id,
            createdBy: item.createdBy,
            deleteRequestedAt: item.deleteRequestedAt,
          });
        } else if (item.status === "idle" && typeof item.kiroSessionId === "string") {
          idle.push({
            id: item.id,
            createdBy: item.createdBy,
            kiroSessionId: item.kiroSessionId,
            updatedAt: item.updatedAt ?? "",
          });
        }
      }
      start = res.LastEvaluatedKey;
    } while (start);
    idle.sort((a, b) => a.updatedAt.localeCompare(b.updatedAt) || a.id.localeCompare(b.id));
    lostDeletes.sort(
      (a, b) => a.deleteRequestedAt.localeCompare(b.deleteRequestedAt) || a.id.localeCompare(b.id),
    );
    return { idle: idle.slice(0, limit), lostDeletes };
  }

  /** List a user's sessions via GSI1, newest first. */
  async listSessionsByUser(
    sub: string,
    opts: { limit: number; cursor?: string } = { limit: 20 },
  ): Promise<{ items: SessionMetaItem[]; cursor?: string }> {
    const res = await this.ddb.send(
      new QueryCommand({
        TableName: this.table,
        IndexName: "GSI1",
        KeyConditionExpression: "GSI1PK = :pk",
        ExpressionAttributeValues: { ":pk": userGsi1Pk(sub) },
        ScanIndexForward: false,
        Limit: opts.limit,
        ExclusiveStartKey: opts.cursor ? JSON.parse(decodeCursor(opts.cursor)) : undefined,
      }),
    );
    return {
      items: (res.Items as SessionMetaItem[] | undefined) ?? [],
      cursor: res.LastEvaluatedKey ? encodeCursor(JSON.stringify(res.LastEvaluatedKey)) : undefined,
    };
  }

  /* -------------------------------- Turns -------------------------------- */

  /**
   * Write a turn row, only when there is none, and say `deleted` when the session is deleted: a
   * turn must not start on a session whose delete has landed, or its row would read `running` for
   * ever. The row is written first and the session read after, so that whichever of the two the
   * delete follows, one of them ends the row: a delete that lands after the write ends it with the
   * turn it finds running (`activeTurnId`), and one that landed before is seen by the read, which
   * ends the row here as failed (`session_deleted`, or `session_deleted_externally`) without an
   * event, since the delete wrote its own. A turn row with no session META (a test, a session that
   * is gone) is kept.
   *
   * Says `exists` and writes nothing when the turn has a row already: a turn that has ended stays
   * ended (ADR 8kq404jn), and the caller reads the row ({@link getTurnSend}) to know whether it is
   * its own (the same put sent again after a lost answer) or one that another delivery wrote. A
   * worker of the version before puts without the condition, for as long as it runs during a deploy.
   */
  async putTurn(
    turn: Omit<TurnItem, "prompt"> & { prompt: string },
  ): Promise<"written" | "deleted" | "exists"> {
    const prompt = await this.spill(
      `prompts/${turn.sessionId}`,
      turn.prompt,
      INLINE_PROMPT_MAX_BYTES,
    );
    let exists = false;
    try {
      await this.ddb.send(
        new PutCommand({
          TableName: this.table,
          Item: { ...turn, prompt, ...this.headOf(prompt, turn.prompt) },
          ConditionExpression: "attribute_not_exists(PK)",
        }),
      );
    } catch (err) {
      if ((err as { name?: string }).name !== "ConditionalCheckFailedException") {
        throw err;
      }
      exists = true;
    }
    // Read after the write in both cases: a row that is there (this put's own first try, whose
    // answer was lost, or another delivery's) may have landed after the delete read the session.
    const session = await this.getSession(turn.sessionId);
    if (!session || !isLockedStatus(session.status)) {
      return exists ? "exists" : "written";
    }
    await this.finishTurn(turn.sessionId, turn.id, {
      status: "failed",
      stopReason:
        session.deletedReason === "external" ? "session_deleted_externally" : "session_deleted",
    });
    return "deleted";
  }

  /** A turn's row. Consistent: a task and the turn route must see a row the caller was just told of. */
  async getTurn(sessionId: string, turnId: string): Promise<TurnItem | null> {
    const res = await this.ddb.send(
      new GetCommand({
        TableName: this.table,
        Key: { PK: sessionPk(sessionId), SK: turnSk(turnId) },
        ConsistentRead: true,
      }),
    );
    const item = res.Item as TurnItem | undefined;
    if (!item) {
      return null;
    }
    return { ...item, prompt: (await this.resolve(item.prompt)) as string };
  }

  /**
   * A turn row as the view needs it: what the row says and the start of its prompt, without
   * reading the prompt from S3 unless the row predates `promptHead`. Consistent, like the session
   * and the queue read beside it: a row that is not seen yet leaves the turn out of the answer
   * while the cursor moves past its only event (SV-16).
   */
  async getTurnHead(
    sessionId: string,
    turnId: string,
  ): Promise<(Omit<TurnItem, "prompt" | "promptHead"> & { asked: string }) | null> {
    const res = await this.ddb.send(
      new GetCommand({
        TableName: this.table,
        Key: { PK: sessionPk(sessionId), SK: turnSk(turnId) },
        ConsistentRead: true,
      }),
    );
    const item = res.Item as TurnItem | undefined;
    if (!item) {
      return null;
    }
    const { prompt, promptHead: _head, ...rest } = item;
    return { ...rest, asked: await this.promptStart(item) };
  }

  /* -------------------------------- Events ------------------------------- */

  /**
   * At most `limit` events with seq > after (without `limit`, as many as one Query returns: 1 MB),
   * oldest first, as stored. Consistent: the session's `eventSeq` is read that way, so a page that
   * ends before it must not miss an event the number was taken for: a payload kept in S3 is still a pointer (see
   * {@link resolveEventPayload}). `more` is DynamoDB's own marker that the page stopped before the
   * end of the range, which is also true when the page ended at exactly `limit`.
   */
  async queryEventsPage(
    sessionId: string,
    after: number,
    limit?: number,
  ): Promise<{ items: EventItem[]; more: boolean }> {
    const res = await this.ddb.send(
      new QueryCommand({
        TableName: this.table,
        KeyConditionExpression: "PK = :pk AND SK BETWEEN :from AND :to",
        ExpressionAttributeValues: {
          ":pk": sessionPk(sessionId),
          ":from": eventSk(after + 1),
          ":to": EVENT_SK_MAX,
        },
        Limit: limit,
        ConsistentRead: true,
      }),
    );
    const items = (res.Items as EventItem[] | undefined) ?? [];
    return { items, more: res.LastEvaluatedKey !== undefined };
  }

  /** The payload of an event read with {@link queryEventsPage}: the S3 object when it was spilled. */
  async resolveEventPayload(payload: unknown): Promise<unknown> {
    return this.resolve(payload);
  }

  /**
   * Allocate the next sequence number from META.eventSeq via a conditional
   * atomic increment, then append the EVT# item at that sequence. Returns the
   * allocated sequence. Append-only; payloads over 64 KB spill to S3.
   */
  async appendEvent(
    sessionId: string,
    event: Omit<EventItem, "PK" | "SK" | "seq" | "ttl">,
  ): Promise<number> {
    const res = await this.ddb.send(
      new UpdateCommand({
        TableName: this.table,
        Key: { PK: sessionPk(sessionId), SK: META_SK },
        UpdateExpression: "SET eventSeq = eventSeq + :one",
        ConditionExpression: "attribute_exists(PK)",
        ExpressionAttributeValues: { ":one": 1 },
        ReturnValues: "UPDATED_NEW",
      }),
    );
    const seq = Number((res.Attributes as { eventSeq: number }).eventSeq);
    const payload = await this.spill(
      `events/${sessionId}`,
      event.payload,
      INLINE_PAYLOAD_MAX_BYTES,
    );
    const item: EventItem = {
      PK: sessionPk(sessionId),
      SK: eventSk(seq),
      seq,
      turnId: event.turnId,
      ts: event.ts,
      type: event.type,
      rawType: event.rawType,
      replay: event.replay,
      payload,
      ttl: ttlFromNow(EVENT_TTL_MS, this.now()),
    };
    await this.ddb.send(new PutCommand({ TableName: this.table, Item: item }));
    return seq;
  }

  /**
   * Read events with seq > after, in cursor order, optionally type-filtered. One Query returns at
   * most 1 MB: without `limit`, a caller that wants the whole range pages on the last seq. With
   * `types` and no `limit` the read goes on to the next page while a page holds no matching event,
   * so a filtered read does not stop at a first page of other types (n76qs6m8); it gives the
   * matches of the first page that has any, or none at the end of the range.
   */
  async queryEvents(
    sessionId: string,
    after: number,
    opts: { limit?: number; types?: string[] } = {},
  ): Promise<EventItem[]> {
    const set = opts.types && opts.types.length > 0 ? new Set(opts.types) : null;
    let from = after;
    for (;;) {
      // The EVT# range is expressed entirely in the key condition. DynamoDB
      // rejects a FilterExpression that references a primary-key attribute (SK),
      // and BETWEEN on zero-padded seqs already excludes META/TURN#/PERM# rows.
      const res = await this.ddb.send(
        new QueryCommand({
          TableName: this.table,
          KeyConditionExpression: "PK = :pk AND SK BETWEEN :from AND :to",
          ExpressionAttributeValues: {
            ":pk": sessionPk(sessionId),
            ":from": eventSk(from + 1),
            ":to": EVENT_SK_MAX,
          },
          Limit: opts.limit,
          ConsistentRead: true,
        }),
      );
      const page = (res.Items as EventItem[] | undefined) ?? [];
      const items = set ? page.filter((e) => set.has(e.type)) : page;
      const last = page[page.length - 1];
      if (
        items.length === 0 &&
        set &&
        opts.limit === undefined &&
        res.LastEvaluatedKey !== undefined &&
        last
      ) {
        from = last.seq;
        continue;
      }
      return Promise.all(
        items.map(async (e) => ({ ...e, payload: await this.resolve(e.payload) })),
      );
    }
  }

  /* ----------------------------- Permissions ----------------------------- */

  async putPermission(
    sessionId: string,
    perm: Omit<PermItem, "PK" | "SK" | "ttl" | "status" | "answer"> &
      Partial<Pick<PermItem, "status" | "answer">>,
  ): Promise<void> {
    const item: PermItem = {
      PK: sessionPk(sessionId),
      SK: permSk(perm.requestId),
      requestId: perm.requestId,
      toolCallId: perm.toolCallId,
      toolCall: perm.toolCall,
      options: perm.options,
      consent: perm.consent ?? null,
      status: perm.status ?? "pending",
      answer: perm.answer ?? null,
      ttl: ttlFromNow(PERMISSION_TIMEOUT_MS, this.now()),
    };
    await this.ddb.send(new PutCommand({ TableName: this.table, Item: item }));
  }

  /** List a session's permission requests, optionally filtered by status. */
  async queryPermissions(
    sessionId: string,
    opts: { status?: PermItem["status"] } = {},
  ): Promise<PermItem[]> {
    const res = await this.ddb.send(
      new QueryCommand({
        TableName: this.table,
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :permPrefix)",
        ExpressionAttributeValues: {
          ":pk": sessionPk(sessionId),
          ":permPrefix": "PERM#",
        },
      }),
    );
    let items = (res.Items as PermItem[] | undefined) ?? [];
    if (opts.status) {
      items = items.filter((p) => p.status === opts.status);
    }
    return items;
  }

  async getPermission(sessionId: string, requestId: string): Promise<PermItem | null> {
    const res = await this.ddb.send(
      new GetCommand({
        TableName: this.table,
        Key: { PK: sessionPk(sessionId), SK: permSk(requestId) },
      }),
    );
    return (res.Item as PermItem | undefined) ?? null;
  }

  async answerPermission(
    sessionId: string,
    requestId: string,
    answer: Record<string, unknown>,
  ): Promise<void> {
    await this.ddb.send(
      new UpdateCommand({
        TableName: this.table,
        Key: { PK: sessionPk(sessionId), SK: permSk(requestId) },
        UpdateExpression: "SET #status = :answered, answer = :answer",
        ConditionExpression: "#status = :pending",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: {
          ":answered": "answered",
          ":answer": answer,
          ":pending": "pending",
        },
      }),
    );
  }

  /* ------------------------------- Config -------------------------------- */

  async putCaps(caps: Omit<CapsItem, "PK" | "SK" | "updatedAt">): Promise<void> {
    const item: CapsItem = { PK: CONFIG_PK, SK: CAPS_SK, updatedAt: this.nowIso(), ...caps };
    await this.ddb.send(new PutCommand({ TableName: this.table, Item: item }));
  }

  async getCaps(): Promise<CapsItem | null> {
    const res = await this.ddb.send(
      new GetCommand({ TableName: this.table, Key: { PK: CONFIG_PK, SK: CAPS_SK } }),
    );
    return (res.Item as CapsItem | undefined) ?? null;
  }

  async putModels(models: string[], source: string): Promise<void> {
    const item: ModelsItem = {
      PK: CONFIG_PK,
      SK: MODELS_SK,
      models,
      source,
      updatedAt: this.nowIso(),
    };
    await this.ddb.send(new PutCommand({ TableName: this.table, Item: item }));
  }

  async getModels(): Promise<ModelsItem | null> {
    const res = await this.ddb.send(
      new GetCommand({ TableName: this.table, Key: { PK: CONFIG_PK, SK: MODELS_SK } }),
    );
    return (res.Item as ModelsItem | undefined) ?? null;
  }

  /* -------------------------------- OAuth -------------------------------- */

  async putOAuthTx(id: string, data: Record<string, unknown>): Promise<void> {
    const item: OAuthTxItem = {
      PK: oauthTxPk(id),
      SK: SINGLETON_SK,
      data,
      ttl: ttlFromNow(OAUTH_TX_TTL_MS, this.now()),
    };
    await this.ddb.send(new PutCommand({ TableName: this.table, Item: item }));
  }

  /**
   * True when an item is past its `ttl`. DynamoDB deletes expired items only
   * eventually (typically within a few days) and reads return them until then,
   * so every read of short-lived state checks this. An item with no `ttl`
   * (a client registered before clients expired) never expires.
   */
  private expired(item: { ttl?: number }): boolean {
    return item.ttl !== undefined && item.ttl <= Math.floor(this.now() / 1000);
  }

  /** The transaction, or null when it is unknown or expired. Strongly consistent. */
  async getOAuthTx(id: string): Promise<OAuthTxItem | null> {
    const res = await this.ddb.send(
      new GetCommand({
        TableName: this.table,
        Key: { PK: oauthTxPk(id), SK: SINGLETON_SK },
        ConsistentRead: true,
      }),
    );
    const item = res.Item as OAuthTxItem | undefined;
    return item && !this.expired(item) ? item : null;
  }

  /**
   * Consume a transaction: a conditional delete that returns the old item, so
   * of two callbacks with the same state exactly one gets it. Null when it is
   * unknown, already consumed or expired (an expired item is deleted too).
   */
  async consumeOAuthTx(id: string): Promise<OAuthTxItem | null> {
    let old: OAuthTxItem | undefined;
    try {
      const res = await this.ddb.send(
        new DeleteCommand({
          TableName: this.table,
          Key: { PK: oauthTxPk(id), SK: SINGLETON_SK },
          ConditionExpression: "attribute_exists(PK)",
          ReturnValues: "ALL_OLD",
        }),
      );
      old = res.Attributes as OAuthTxItem | undefined;
    } catch (err) {
      if ((err as { name?: string }).name !== "ConditionalCheckFailedException") {
        throw err;
      }
    }
    return old && !this.expired(old) ? old : null;
  }

  async putOAuthCode(
    sha256Code: string,
    code: Omit<OAuthCodeItem, "PK" | "SK" | "ttl">,
  ): Promise<void> {
    const item: OAuthCodeItem = {
      PK: oauthCodePk(sha256Code),
      SK: SINGLETON_SK,
      ttl: ttlFromNow(OAUTH_CODE_TTL_MS, this.now()),
      ...code,
    };
    await this.ddb.send(new PutCommand({ TableName: this.table, Item: item }));
  }

  /**
   * Consume an OAuth code: read-and-delete atomically (deleted on first use,
   * also when it has expired). Null when unknown, already used or expired.
   */
  async consumeOAuthCode(sha256Code: string): Promise<OAuthCodeItem | null> {
    const res = await this.ddb.send(
      new DeleteCommand({
        TableName: this.table,
        Key: { PK: oauthCodePk(sha256Code), SK: SINGLETON_SK },
        ReturnValues: "ALL_OLD",
      }),
    );
    const item = res.Attributes as OAuthCodeItem | undefined;
    return item && !this.expired(item) ? item : null;
  }

  async putCimd(
    sha256ClientId: string,
    document: Record<string, unknown>,
    maxAgeMs: number,
  ): Promise<void> {
    const ttlMs = Math.min(maxAgeMs, OAUTH_CIMD_MAX_TTL_MS);
    const item: OAuthCimdItem = {
      PK: oauthCimdPk(sha256ClientId),
      SK: SINGLETON_SK,
      document,
      ttl: ttlFromNow(ttlMs, this.now()),
    };
    await this.ddb.send(new PutCommand({ TableName: this.table, Item: item }));
  }

  async getCimd(sha256ClientId: string): Promise<OAuthCimdItem | null> {
    const res = await this.ddb.send(
      new GetCommand({
        TableName: this.table,
        Key: { PK: oauthCimdPk(sha256ClientId), SK: SINGLETON_SK },
      }),
    );
    return (res.Item as OAuthCimdItem | undefined) ?? null;
  }

  /* ---------------------- Dynamic client registration -------------------- */

  /**
   * Persist a dynamically-registered OAuth client (RFC 7591) with a `ttl`
   * {@link OAUTH_CLIENT_TTL_MS} from now. The `attribute_not_exists(PK)`
   * condition guarantees a re-used `client_id` can never overwrite an existing
   * registration.
   */
  async putClient(item: Omit<RegisteredClientItem, "ttl">): Promise<void> {
    const stored: RegisteredClientItem = {
      ...item,
      ttl: ttlFromNow(OAUTH_CLIENT_TTL_MS, this.now()),
    };
    await this.ddb.send(
      new PutCommand({
        TableName: this.table,
        Item: stored,
        ConditionExpression: "attribute_not_exists(PK)",
      }),
    );
  }

  /** The client, or null when it is unknown or expired. Strongly consistent. */
  async getClient(clientId: string): Promise<RegisteredClientItem | null> {
    const res = await this.ddb.send(
      new GetCommand({
        TableName: this.table,
        Key: { PK: clientPk(clientId), SK: SINGLETON_SK },
        ConsistentRead: true,
      }),
    );
    const item = res.Item as RegisteredClientItem | undefined;
    return item && !this.expired(item) ? item : null;
  }

  /**
   * Push a client's `ttl` out to {@link OAUTH_CLIENT_TTL_MS} from now, at most
   * once per {@link OAUTH_CLIENT_RENEW_AFTER_MS}. `currentTtl` is the `ttl` of
   * the item the caller just read: no write is made when it is recent enough
   * or absent (a registration made before clients expired is left as it is).
   * The write is conditional on the stored `ttl` still being old, so two
   * concurrent callers do not both write.
   */
  async renewClient(clientId: string, currentTtl: number | undefined): Promise<void> {
    if (currentTtl === undefined) {
      return;
    }
    const nowMs = this.now();
    const renewBelow = ttlFromNow(OAUTH_CLIENT_TTL_MS - OAUTH_CLIENT_RENEW_AFTER_MS, nowMs);
    if (currentTtl >= renewBelow) {
      return;
    }
    try {
      await this.ddb.send(
        new UpdateCommand({
          TableName: this.table,
          Key: { PK: clientPk(clientId), SK: SINGLETON_SK },
          UpdateExpression: "SET #ttl = :ttl",
          ConditionExpression: "attribute_exists(#ttl) AND #ttl < :renewBelow",
          ExpressionAttributeNames: { "#ttl": "ttl" },
          ExpressionAttributeValues: {
            ":ttl": ttlFromNow(OAUTH_CLIENT_TTL_MS, nowMs),
            ":renewBelow": renewBelow,
          },
        }),
      );
    } catch (err) {
      if ((err as { name?: string }).name !== "ConditionalCheckFailedException") {
        throw err;
      }
    }
  }

  /* ------------------------------ Turn state ----------------------------- */

  /**
   * End a turn row: status, stop reason and end time. The first ending stands: a turn that has
   * ended (completed, failed, refused, cancelled) is left as it is, with its reason and time, and
   * the caller is told (`already_ended`) so that it can stop. Says `missing` when the row is absent.
   */
  async finishTurn(
    sessionId: string,
    turnId: string,
    patch: { status: TurnItem["status"]; stopReason: string | null },
  ): Promise<TurnEnd> {
    const ended = await this.endTurnRow(sessionId, turnId, patch, false);
    return ended === "sent" ? "already_ended" : ended;
  }

  /**
   * End a turn row as {@link finishTurn} does, but only while the row says its prompt has not been
   * sent (`sendState` `not_sent`). The condition is in the write, so that of a worker that marks the
   * row `sending` ({@link markPromptSending}) and a worker that ends it for a prompt Kiro never got,
   * the one whose write comes first stands, and the other is refused: a prompt is never sent for a
   * turn that has been ended as unsent, and a turn is never ended as unsent after its prompt may
   * have been sent. Says `sent` for a row that is open and does not say `not_sent`, which includes a
   * row of the version before the mark (nothing is known about it).
   */
  async endUnsentTurn(
    sessionId: string,
    turnId: string,
    patch: { status: TurnItem["status"]; stopReason: string | null },
  ): Promise<UnsentTurnEnd> {
    return this.endTurnRow(sessionId, turnId, patch, true);
  }

  private async endTurnRow(
    sessionId: string,
    turnId: string,
    patch: { status: TurnItem["status"]; stopReason: string | null },
    onlyUnsent: boolean,
  ): Promise<UnsentTurnEnd> {
    const values: Record<string, unknown> = {
      ":status": patch.status,
      ":stopReason": patch.stopReason,
      ":endedAt": this.nowIso(),
    };
    const open = OPEN_TURN_STATUSES.map((status, i) => {
      values[`:open${i}`] = status;
      return `:open${i}`;
    });
    if (onlyUnsent) {
      values[":notSent"] = "not_sent" satisfies TurnSendState;
    }
    const key = { PK: sessionPk(sessionId), SK: turnSk(turnId) };
    try {
      await this.ddb.send(
        new UpdateCommand({
          TableName: this.table,
          Key: key,
          UpdateExpression: "SET #status = :status, stopReason = :stopReason, endedAt = :endedAt",
          ConditionExpression: `attribute_exists(PK) AND #status IN (${open.join(", ")})${
            onlyUnsent ? " AND sendState = :notSent" : ""
          }`,
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: values,
        }),
      );
      return "ended";
    } catch (err) {
      if ((err as { name?: string }).name !== "ConditionalCheckFailedException") {
        throw err;
      }
    }
    const row = await this.ddb.send(
      new GetCommand({ TableName: this.table, Key: key, ConsistentRead: true }),
    );
    if (!row.Item) {
      return "missing";
    }
    const status = (row.Item as { status?: TurnItem["status"] }).status;
    return onlyUnsent && status !== undefined && OPEN_TURN_STATUSES.includes(status)
      ? "sent"
      : "already_ended";
  }

  /**
   * Record, right before the prompt is sent, that it is about to be, with the turn's place in
   * Kiro's history. Written only while the turn is open, so that a prompt is never sent for a turn
   * that was ended in the meantime (`ended`; `missing` when there is no row). Writing it again with
   * the same place is harmless, which a write whose answer was lost needs.
   */
  async markPromptSending(
    sessionId: string,
    turnId: string,
    turnOrdinal: number,
  ): Promise<PromptMark> {
    const values: Record<string, unknown> = {
      ":sending": "sending" satisfies TurnSendState,
      ":ordinal": turnOrdinal,
      ":at": this.nowIso(),
    };
    const open = OPEN_TURN_STATUSES.map((status, i) => {
      values[`:open${i}`] = status;
      return `:open${i}`;
    });
    const key = { PK: sessionPk(sessionId), SK: turnSk(turnId) };
    try {
      await this.ddb.send(
        new UpdateCommand({
          TableName: this.table,
          Key: key,
          UpdateExpression: "SET sendState = :sending, turnOrdinal = :ordinal, sendingAt = :at",
          ConditionExpression: `attribute_exists(PK) AND #status IN (${open.join(", ")})`,
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: values,
        }),
      );
      return "marked";
    } catch (err) {
      if ((err as { name?: string }).name !== "ConditionalCheckFailedException") {
        throw err;
      }
    }
    const row = await this.ddb.send(
      new GetCommand({ TableName: this.table, Key: key, ConsistentRead: true }),
    );
    return row.Item ? "ended" : "missing";
  }

  /**
   * What a turn row says about its prompt, without reading the prompt itself (which may be an S3
   * object). Consistent. Null when there is no row.
   */
  async getTurnSend(sessionId: string, turnId: string): Promise<TurnSend | null> {
    const res = await this.ddb.send(
      new GetCommand({
        TableName: this.table,
        Key: { PK: sessionPk(sessionId), SK: turnSk(turnId) },
        ConsistentRead: true,
        ProjectionExpression: "#status, stopReason, sendState, turnOrdinal, sendingAt",
        ExpressionAttributeNames: { "#status": "status" },
      }),
    );
    const item = res.Item as (TurnSend & Record<string, unknown>) | undefined;
    if (!item) {
      return null;
    }
    // Only these fields, whatever the table's answer holds (a test double may ignore the projection).
    return {
      status: item.status,
      stopReason: item.stopReason ?? null,
      ...(item.sendState !== undefined ? { sendState: item.sendState } : {}),
      ...(item.turnOrdinal !== undefined ? { turnOrdinal: item.turnOrdinal } : {}),
      ...(item.sendingAt !== undefined ? { sendingAt: item.sendingAt } : {}),
    };
  }

  /* ------------------------------ PR links ------------------------------- */

  /**
   * A PR's link row. Eventually consistent unless `consistent` is set, which costs twice the read
   * units: a caller whose answer a person reads right after a link or an unlink asks for it.
   */
  async getPrLink(key: string, opts: { consistent?: boolean } = {}): Promise<PrLinkItem | null> {
    const res = await this.ddb.send(
      new GetCommand({
        TableName: this.table,
        Key: { PK: ghPrPk(key), SK: GH_LINK_SK },
        ...(opts.consistent ? { ConsistentRead: true } : {}),
      }),
    );
    return (res.Item as PrLinkItem | undefined) ?? null;
  }

  /**
   * Link a PR to a session. A PR links to at most one session: the PR row is
   * written with `attribute_not_exists(PK)`, together with the reverse row, in
   * one transaction. When the PR is already linked nothing is written and the
   * existing link is returned (never overwritten).
   */
  async createLink(args: {
    repo: string;
    number: number;
    sessionId: string;
    linkedBy: LinkMethod;
    prState: PrState;
    headSha: string | null;
    baseRef?: string | null;
    /** What caused the link, for the change feed. Defaults to the method (a manual link: rest). */
    source?: FeedSource;
    /** Recorded on the call's idempotency reservation with the link, in one transaction. */
    mark?: EffectMark<PrLinkItem>;
  }): Promise<{ created: true; link: PrLinkItem } | { created: false; existing: PrLinkItem }> {
    const pr = `${args.repo}#${args.number}`;
    const linkedAt = this.nowIso();
    const link: PrLinkItem = {
      PK: ghPrPk(pr),
      SK: GH_LINK_SK,
      pr,
      repo: args.repo,
      number: args.number,
      sessionId: args.sessionId,
      linkedBy: args.linkedBy,
      linkedAt,
      prState: args.prState,
      headSha: args.headSha,
      baseRef: args.baseRef ?? null,
      GSI1PK: ghRepoGsi1Pk(args.repo),
      GSI1SK: ghLinkGsi1Sk(isOpenState(args.prState), args.number),
      ...(isOpenState(args.prState) ? { GSI2PK: SWEEP_LINK_PK, GSI2SK: sweepLinkSk(pr) } : {}),
    };
    const reverse: SessionLinkItem = {
      PK: sessionPk(args.sessionId),
      SK: sessionLinkSk(pr),
      pr,
      repo: args.repo,
      number: args.number,
      sessionId: args.sessionId,
      linkedBy: args.linkedBy,
      linkedAt,
    };
    try {
      await this.transactMarked(
        await this.ownerOf(args.sessionId),
        [
          {
            Put: {
              TableName: this.table,
              Item: link,
              ConditionExpression: "attribute_not_exists(PK)",
            },
          },
          { Put: { TableName: this.table, Item: reverse } },
        ],
        [
          {
            sessionId: args.sessionId,
            pr,
            type: "link.added",
            source: args.source ?? (args.linkedBy === "manual" ? "rest" : args.linkedBy),
            payload: { method: args.linkedBy, prState: args.prState },
          },
        ],
        resolveMark(args.mark, link),
      );
      return { created: true, link };
    } catch (err) {
      if (!(err instanceof FeedConflictError)) {
        throw err;
      }
      const existing = await this.getPrLink(pr);
      if (!existing) {
        throw err;
      }
      return { created: false, existing };
    }
  }

  /**
   * A session's linked PRs, with the PR-side state, oldest first. With `consistent` both reads, the
   * Query of the session's reverse rows and the Get of each PR row, are strongly consistent (a
   * second read unit each, where an eventually consistent one costs half), so that a link or an
   * unlink that was answered is seen. A decision to delete reads consistently (auto-close does), and so does
   * the routing of a webhook event, since a stale answer there drops a merged event for good or
   * wakes a session that was unlinked. The callers left on the cheaper read, such as `holdMsFor`,
   * only hold a wake too short, which costs a turn.
   */
  async queryLinks(sessionId: string, opts: { consistent?: boolean } = {}): Promise<PrLinkItem[]> {
    const res = await this.ddb.send(
      new QueryCommand({
        TableName: this.table,
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :p)",
        ExpressionAttributeValues: { ":pk": sessionPk(sessionId), ":p": SESSION_LINK_PREFIX },
        ...(opts.consistent ? { ConsistentRead: true } : {}),
      }),
    );
    const reverse = (res.Items as SessionLinkItem[] | undefined) ?? [];
    const links = await Promise.all(reverse.map((r) => this.getPrLink(r.pr, opts)));
    return links.filter((l): l is PrLinkItem => l !== null && l.sessionId === sessionId);
  }

  /**
   * The links of a repo whose PR is open (or of unknown state), via GSI1. Links
   * written before the index existed are not found until their PR state is next
   * refreshed (see {@link updateLinkState}).
   */
  async queryOpenLinks(repo: string): Promise<PrLinkItem[]> {
    const items: PrLinkItem[] = [];
    let cursor: Record<string, unknown> | undefined;
    do {
      const res = await this.ddb.send(
        new QueryCommand({
          TableName: this.table,
          IndexName: "GSI1",
          KeyConditionExpression: "GSI1PK = :pk AND begins_with(GSI1SK, :p)",
          ExpressionAttributeValues: { ":pk": ghRepoGsi1Pk(repo), ":p": GH_LINK_OPEN_PREFIX },
          ExclusiveStartKey: cursor,
        }),
      );
      items.push(...((res.Items as PrLinkItem[] | undefined) ?? []));
      cursor = res.LastEvaluatedKey as Record<string, unknown> | undefined;
    } while (cursor);
    return items.filter((l) => isOpenState(l.prState));
  }

  /** Remove a link. Only the owning session can remove it. Returns false when there was none. */
  async deleteLink(
    key: string,
    sessionId: string,
    opts: { source?: FeedSource; mark?: EffectMark } = {},
  ): Promise<boolean> {
    try {
      await this.transactMarked(
        await this.ownerOf(sessionId),
        [
          {
            Delete: {
              TableName: this.table,
              Key: { PK: ghPrPk(key), SK: GH_LINK_SK },
              ConditionExpression: "sessionId = :sessionId",
              ExpressionAttributeValues: { ":sessionId": sessionId },
            },
          },
          {
            Delete: {
              TableName: this.table,
              Key: { PK: sessionPk(sessionId), SK: sessionLinkSk(key) },
            },
          },
        ],
        [
          {
            sessionId,
            pr: key,
            type: "link.removed",
            source: opts.source ?? "rest",
            payload: { reason: "unlinked" },
          },
        ],
        resolveMark(opts.mark, undefined as never),
      );
      return true;
    } catch (err) {
      if (err instanceof FeedConflictError) {
        return false;
      }
      throw err;
    }
  }

  /**
   * Refresh the PR-side state of an existing link (from webhook payloads). A change of `prState` is
   * written with its `link.state_changed` event in one transaction; a refresh of the head or base
   * alone, or of the same state, is not a change a reader follows and writes no event.
   */
  async updateLinkState(
    key: string,
    patch: { prState?: PrState; headSha?: string | null; baseRef?: string | null },
    opts: { source?: FeedSource } = {},
  ): Promise<void> {
    const sets: string[] = [];
    const removes: string[] = [];
    const values: Record<string, unknown> = {};
    if (patch.prState !== undefined) {
      sets.push("prState = :prState");
      values[":prState"] = patch.prState;
      // Keep GSI1 in step with the state (this also indexes links that predate it).
      const hash = key.lastIndexOf("#");
      const number = Number(key.slice(hash + 1));
      if (hash > 0 && Number.isInteger(number)) {
        sets.push("GSI1PK = :gsi1pk", "GSI1SK = :gsi1sk");
        values[":gsi1pk"] = ghRepoGsi1Pk(key.slice(0, hash));
        values[":gsi1sk"] = ghLinkGsi1Sk(isOpenState(patch.prState), number);
        // The sweep's index holds a link only while its PR is open (or not known yet).
        if (isOpenState(patch.prState)) {
          sets.push("GSI2PK = :gsi2pk", "GSI2SK = :gsi2sk");
          values[":gsi2pk"] = SWEEP_LINK_PK;
          values[":gsi2sk"] = sweepLinkSk(key);
        } else {
          removes.push("GSI2PK", "GSI2SK");
        }
      }
    }
    if (patch.baseRef !== undefined) {
      sets.push("baseRef = :baseRef");
      values[":baseRef"] = patch.baseRef;
    }
    if (patch.headSha !== undefined) {
      sets.push("headSha = :headSha");
      values[":headSha"] = patch.headSha;
    }
    if (sets.length === 0) {
      return;
    }
    const updateExpression = `SET ${sets.join(", ")}${removes.length > 0 ? ` REMOVE ${removes.join(", ")}` : ""}`;
    const Key = { PK: ghPrPk(key), SK: GH_LINK_SK };
    for (let attempt = 1; ; attempt++) {
      const current = patch.prState !== undefined ? await this.getPrLink(key) : null;
      const changes = current !== null && patch.prState !== current.prState;
      try {
        if (changes && current) {
          await this.feed.transact(
            await this.ownerOf(current.sessionId),
            [
              {
                Update: {
                  TableName: this.table,
                  Key,
                  UpdateExpression: updateExpression,
                  ConditionExpression: "attribute_exists(PK) AND prState = :prevState",
                  ExpressionAttributeValues: { ...values, ":prevState": current.prState },
                },
              },
            ],
            [
              {
                sessionId: current.sessionId,
                pr: key,
                type: "link.state_changed",
                source: opts.source ?? "webhook",
                payload: { from: current.prState, to: patch.prState },
              },
            ],
          );
        } else {
          await this.ddb.send(
            new UpdateCommand({
              TableName: this.table,
              Key,
              UpdateExpression: updateExpression,
              ConditionExpression: "attribute_exists(PK)",
              ExpressionAttributeValues: values,
            }),
          );
        }
        return;
      } catch (err) {
        // The link is gone, or (with an event) its state moved under us: read it again.
        const name = (err as { name?: string }).name;
        if (err instanceof FeedConflictError) {
          if (attempt >= 3 || (await this.getPrLink(key)) === null) {
            return;
          }
          continue;
        }
        if (name !== "ConditionalCheckFailedException") {
          throw err;
        }
        return;
      }
    }
  }

  /* ------------------------------ PR waits ------------------------------- */

  /**
   * Register a wait: the session wants a wake when the PR merges or closes. One item, written
   * with `attribute_not_exists(PK)`, so registering twice is a no-op that returns the first one.
   * `pr` is the canonical lower-cased `owner/repo#n` (see prKeyOf).
   */
  async createWait(args: {
    sessionId: string;
    pr: string;
    source: WaitSource;
    /** Recorded on the call's idempotency reservation with the wait, in one transaction. */
    mark?: EffectMark<PrWaitItem>;
  }): Promise<{ created: true; wait: PrWaitItem } | { created: false; wait: PrWaitItem }> {
    const hash = args.pr.lastIndexOf("#");
    const wait: PrWaitItem = {
      PK: sessionPk(args.sessionId),
      SK: waitSk(args.pr),
      sessionId: args.sessionId,
      pr: args.pr,
      repo: args.pr.slice(0, hash),
      number: Number(args.pr.slice(hash + 1)),
      source: args.source,
      createdAt: this.nowIso(),
      GSI1PK: ghWaitGsi1Pk(args.pr),
      GSI1SK: args.sessionId,
      GSI2PK: SWEEP_WAIT_PK,
      GSI2SK: sweepWaitSk(args.pr, args.sessionId),
    };
    try {
      await this.transactMarked(
        await this.ownerOf(args.sessionId),
        [
          {
            Put: {
              TableName: this.table,
              Item: wait,
              ConditionExpression: "attribute_not_exists(PK)",
            },
          },
        ],
        [
          {
            sessionId: args.sessionId,
            pr: args.pr,
            type: "wait.registered",
            source: args.source,
            payload: { waitSource: args.source },
          },
        ],
        resolveMark(args.mark, wait),
      );
      return { created: true, wait };
    } catch (err) {
      if (!(err instanceof FeedConflictError)) {
        throw err;
      }
      const existing = await this.getWait(args.sessionId, args.pr);
      if (!existing) {
        throw err;
      }
      return { created: false, wait: existing };
    }
  }

  async getWait(sessionId: string, pr: string): Promise<PrWaitItem | null> {
    const res = await this.ddb.send(
      new GetCommand({
        TableName: this.table,
        Key: { PK: sessionPk(sessionId), SK: waitSk(pr) },
        ConsistentRead: true,
      }),
    );
    return (res.Item as PrWaitItem | undefined) ?? null;
  }

  /** The PRs a session waits for, oldest PR key first. */
  async queryWaits(sessionId: string): Promise<PrWaitItem[]> {
    const items: PrWaitItem[] = [];
    let cursor: Record<string, unknown> | undefined;
    do {
      const res = await this.ddb.send(
        new QueryCommand({
          TableName: this.table,
          KeyConditionExpression: "PK = :pk AND begins_with(SK, :p)",
          ExpressionAttributeValues: { ":pk": sessionPk(sessionId), ":p": WAIT_PREFIX },
          ConsistentRead: true,
          ExclusiveStartKey: cursor,
        }),
      );
      items.push(...((res.Items as PrWaitItem[] | undefined) ?? []));
      cursor = res.LastEvaluatedKey as Record<string, unknown> | undefined;
    } while (cursor);
    return items;
  }

  /**
   * The sessions waiting for a PR, via GSI1. A global index read is eventually consistent: a wait
   * written a moment ago may be missing. Registering a wait therefore always reads the PR after
   * storing it (the `wait_check` message), which covers the PR having merged in that window.
   */
  async queryWaiters(pr: string): Promise<PrWaitItem[]> {
    const items: PrWaitItem[] = [];
    let cursor: Record<string, unknown> | undefined;
    do {
      const res = await this.ddb.send(
        new QueryCommand({
          TableName: this.table,
          IndexName: "GSI1",
          KeyConditionExpression: "GSI1PK = :pk",
          ExpressionAttributeValues: { ":pk": ghWaitGsi1Pk(pr) },
          ExclusiveStartKey: cursor,
        }),
      );
      items.push(...((res.Items as PrWaitItem[] | undefined) ?? []));
      cursor = res.LastEvaluatedKey as Record<string, unknown> | undefined;
    } while (cursor);
    return items;
  }

  /**
   * Every open wait, across accounts, from the sweep's sparse index (GSI2), sorted by PR so that
   * the waits for one PR are adjacent. A global index read is eventually consistent: a wait written
   * a moment ago may be missing, and the next run finds it. Waits written before the index existed
   * are not in it until `backfillSweepIndex` has run (tasks/).
   */
  async queryOpenWaits(): Promise<PrWaitItem[]> {
    return this.querySweepIndex<PrWaitItem>(SWEEP_WAIT_PK);
  }

  /**
   * Every linked PR that is open or not known yet, across accounts and repos, from GSI2. The
   * sweep groups them by repo and base branch.
   */
  async queryOpenLinkIndex(): Promise<PrLinkItem[]> {
    const links = await this.querySweepIndex<PrLinkItem>(SWEEP_LINK_PK);
    return links.filter((l) => isOpenState(l.prState));
  }

  private async querySweepIndex<T>(pk: string): Promise<T[]> {
    const items: T[] = [];
    let cursor: Record<string, unknown> | undefined;
    do {
      const res = await this.ddb.send(
        new QueryCommand({
          TableName: this.table,
          IndexName: "GSI2",
          KeyConditionExpression: "GSI2PK = :pk",
          ExpressionAttributeValues: { ":pk": pk },
          ExclusiveStartKey: cursor,
        }),
      );
      items.push(...((res.Items as T[] | undefined) ?? []));
      cursor = res.LastEvaluatedKey as Record<string, unknown> | undefined;
    } while (cursor);
    return items;
  }

  /**
   * Remove every wait of a session, each with its `wait.removed` event (`session_deleted`) in one
   * transaction. A wait that went meanwhile (it fired, or the caller removed it) is not counted.
   * Returns the number removed. Called when a session is deleted, so no wait outlives its session.
   */
  async deleteSessionWaits(sessionId: string, opts: { source?: FeedSource } = {}): Promise<number> {
    let removed = 0;
    for (const wait of await this.queryWaits(sessionId)) {
      if (await this.deleteWait(sessionId, wait.pr, { reason: "session_deleted", ...opts })) {
        removed++;
      }
    }
    return removed;
  }

  /** The tip a base branch had when it was last checked, or null. */
  async getBaseTip(repo: string, base: string): Promise<BaseTipItem | null> {
    const res = await this.ddb.send(
      new GetCommand({
        TableName: this.table,
        Key: { PK: ghBaseTipPk(repo, base), SK: GH_BASE_TIP_SK },
        ConsistentRead: true,
      }),
    );
    return (res.Item as BaseTipItem | undefined) ?? null;
  }

  /** Record the tip a base branch had when it was checked. Last write wins. */
  async putBaseTip(args: {
    repo: string;
    base: string;
    sha: string;
    afterPr: number | null;
  }): Promise<void> {
    const item: BaseTipItem = {
      PK: ghBaseTipPk(args.repo, args.base),
      SK: GH_BASE_TIP_SK,
      repo: args.repo.toLowerCase(),
      base: args.base,
      sha: args.sha,
      afterPr: args.afterPr,
      checkedAt: this.nowIso(),
    };
    await this.ddb.send(new PutCommand({ TableName: this.table, Item: item }));
  }

  /**
   * Remove a wait, with its `wait.removed` event. True for the one caller whose delete removed it,
   * false when there was none, so a wait removed by a webhook and by a re-check at once is removed
   * once. `reason` is why: `stopped` by the caller (the default), `registration_failed`, or
   * `session_deleted` (the session is gone, so nothing is left to wake). A wait that fires goes
   * through {@link fireWait}, which also writes the wake.
   */
  async deleteWait(
    sessionId: string,
    pr: string,
    opts: {
      reason?: "stopped" | "registration_failed" | "session_deleted";
      source?: FeedSource;
      /** Recorded on the call's idempotency reservation with the removal, in one transaction. */
      mark?: EffectMark;
    } = {},
  ): Promise<boolean> {
    try {
      await this.transactMarked(
        await this.ownerOf(sessionId),
        [this.waitDelete(sessionId, pr)],
        [
          {
            sessionId,
            pr,
            type: "wait.removed",
            source: opts.source ?? "rest",
            payload: { reason: opts.reason ?? "stopped" },
          },
        ],
        resolveMark(opts.mark, undefined as never),
      );
      return true;
    } catch (err) {
      if (err instanceof FeedConflictError) {
        return false;
      }
      throw err;
    }
  }

  private waitDelete(sessionId: string, pr: string): TransactOp {
    return {
      Delete: {
        TableName: this.table,
        Key: { PK: sessionPk(sessionId), SK: waitSk(pr) },
        ConditionExpression: "attribute_exists(PK)",
      },
    };
  }

  /**
   * Fire a wait: remove it and write the wake that tells the session, with both events, in one
   * transaction. The delete is the claim: of a webhook and a check that fire the same wait at once,
   * only one commits, and a wake that cannot be written leaves the wait where it was. False when
   * the wait was already gone (nothing is written).
   */
  async fireWait(args: {
    sessionId: string;
    pr: string;
    /** Why it fired: the awaited PR merged, was closed, or could not be read. */
    reason: "merged" | "closed" | "unreadable";
    item: InboxItem;
    /** What read GitHub: a webhook, or the check made on registration (a sweep). */
    source: FeedSource;
  }): Promise<boolean> {
    const item: InboxItem = { ...args.item, origin: args.source };
    try {
      await this.feed.transact(
        await this.ownerOf(args.sessionId),
        [
          this.waitDelete(args.sessionId, args.pr),
          {
            Put: {
              TableName: this.table,
              Item: item,
              ConditionExpression: "attribute_not_exists(PK)",
            },
          },
        ],
        [
          {
            sessionId: args.sessionId,
            pr: args.pr,
            type: "wait.removed",
            source: args.source,
            payload: { reason: args.reason },
          },
          wakeDraft(item, "wake.queued", { merged: false }),
        ],
      );
      return true;
    } catch (err) {
      if (err instanceof FeedConflictError && err.index === 0) {
        return false;
      }
      throw err;
    }
  }

  /* ----------------------------- GitHub deliveries ----------------------- */

  /**
   * Store a verified delivery and claim its id in one conditional put. Returns
   * false when the id was already seen (a duplicate or a redelivery). Bodies
   * over the inline threshold are written to S3 under a key derived from the
   * delivery id, so a duplicate rewrites the same object instead of leaking.
   */
  async putDelivery(args: {
    deliveryId: string;
    event: string;
    action: string | null;
    repo: string | null;
    rawBody: string;
  }): Promise<boolean> {
    let body: string | S3Pointer = args.rawBody;
    const bytes = byteLength(args.rawBody);
    if (bytes > INLINE_PAYLOAD_MAX_BYTES) {
      const key = `github/deliveries/${args.deliveryId}.json`;
      await this.s3.send(
        new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: args.rawBody }),
      );
      body = { s3: true, bucket: this.bucket, key, bytes };
    }
    const item: DeliveryItem = {
      PK: ghDeliveryPk(args.deliveryId),
      SK: "A",
      deliveryId: args.deliveryId,
      event: args.event,
      action: args.action,
      repo: args.repo,
      receivedAt: this.nowIso(),
      status: "received",
      body,
      ttl: ttlFromNow(GITHUB_DELIVERY_TTL_MS, this.now()),
    };
    try {
      await this.ddb.send(
        new PutCommand({
          TableName: this.table,
          Item: item,
          ConditionExpression: "attribute_not_exists(PK)",
        }),
      );
      return true;
    } catch (err) {
      if ((err as { name?: string }).name === "ConditionalCheckFailedException") {
        return false;
      }
      throw err;
    }
  }

  /** Forget a delivery id, so GitHub's redelivery of it is accepted again (used when it could not be enqueued). */
  async deleteDelivery(deliveryId: string): Promise<void> {
    await this.ddb.send(
      new DeleteCommand({
        TableName: this.table,
        Key: { PK: ghDeliveryPk(deliveryId), SK: "A" },
      }),
    );
  }

  /** Read a delivery; `rawBody` is the original request body (resolved from S3 when spilled). */
  async getDelivery(deliveryId: string): Promise<(DeliveryItem & { rawBody: string }) | null> {
    const res = await this.ddb.send(
      new GetCommand({
        TableName: this.table,
        Key: { PK: ghDeliveryPk(deliveryId), SK: "A" },
      }),
    );
    const item = res.Item as DeliveryItem | undefined;
    if (!item) {
      return null;
    }
    if (typeof item.body === "string") {
      return { ...item, rawBody: item.body };
    }
    const obj = await this.s3.send(
      new GetObjectCommand({ Bucket: item.body.bucket, Key: item.body.key }),
    );
    return { ...item, rawBody: (await obj.Body?.transformToString()) ?? "" };
  }

  async setDeliveryStatus(deliveryId: string, status: DeliveryStatus): Promise<void> {
    await this.ddb.send(
      new UpdateCommand({
        TableName: this.table,
        Key: { PK: ghDeliveryPk(deliveryId), SK: "A" },
        UpdateExpression: "SET #status = :status",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: { ":status": status },
      }),
    );
  }

  /* -------------------------------- Inbox -------------------------------- */

  /** Add a wake to the session's inbox, with its `wake.queued` event. */
  async putInboxItem(item: InboxItem, opts: { source?: FeedSource } = {}): Promise<void> {
    const stored: InboxItem = { ...item, origin: opts.source ?? item.origin ?? "webhook" };
    await this.feed.transact(
      await this.ownerOf(item.sessionId),
      [
        {
          Put: {
            TableName: this.table,
            Item: stored,
            ConditionExpression: "attribute_not_exists(PK)",
          },
        },
      ],
      [wakeDraft(stored, "wake.queued", { merged: false })],
    );
  }

  async getInboxItem(sessionId: string, id: string): Promise<InboxItem | null> {
    const res = await this.ddb.send(
      new GetCommand({
        TableName: this.table,
        Key: { PK: sessionPk(sessionId), SK: `${INBOX_PREFIX}${id}` },
        ConsistentRead: true,
      }),
    );
    return (res.Item as InboxItem | undefined) ?? null;
  }

  /** A session's inbox items, oldest first, optionally only one status. Strongly consistent. */
  async queryInbox(
    sessionId: string,
    opts: { status?: InboxItem["status"] } = {},
  ): Promise<InboxItem[]> {
    const res = await this.ddb.send(
      new QueryCommand({
        TableName: this.table,
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :p)",
        ExpressionAttributeValues: { ":pk": sessionPk(sessionId), ":p": INBOX_PREFIX },
        ScanIndexForward: true,
        // Consistent, like the read of the wait beside it in getWaitState: a wake written with the
        // removal of its wait must be seen, or a wait that fired reads as cancelled, which is final.
        ConsistentRead: true,
      }),
    );
    let items = (res.Items as InboxItem[] | undefined) ?? [];
    if (opts.status) {
      items = items.filter((i) => i.status === opts.status);
    }
    return items;
  }

  /**
   * Move an inbox item from one status to another. With `event`, the item is read first and the
   * update is written with the event it returns (null for none) in one transaction.
   */
  private async inboxTransition(
    sessionId: string,
    id: string,
    from: InboxItem["status"],
    set: Record<string, unknown>,
    extraCondition?: { name: string; value: unknown },
    event?: (item: InboxItem) => FeedDraft | null,
  ): Promise<boolean> {
    const sets: string[] = [];
    const names: Record<string, string> = { "#status": "status" };
    const values: Record<string, unknown> = { ":from": from };
    for (const [k, v] of Object.entries(set)) {
      names[`#${k}`] = k;
      values[`:${k}`] = v;
      sets.push(`#${k} = :${k}`);
    }
    let condition = "#status = :from";
    if (extraCondition) {
      names[`#${extraCondition.name}`] = extraCondition.name;
      values[`:c_${extraCondition.name}`] = extraCondition.value;
      condition += ` AND #${extraCondition.name} = :c_${extraCondition.name}`;
    }
    const Key = { PK: sessionPk(sessionId), SK: `${INBOX_PREFIX}${id}` };
    try {
      const item = event ? await this.getInboxItem(sessionId, id) : null;
      const draft = item && event ? event(item) : null;
      if (event && !item) {
        return false;
      }
      if (draft) {
        // ExpressionAttributeNames are only valid when a name is used, which they all are.
        await this.feed.transact(
          await this.ownerOf(sessionId),
          [
            {
              Update: {
                TableName: this.table,
                Key,
                UpdateExpression: `SET ${sets.join(", ")}`,
                ConditionExpression: condition,
                ExpressionAttributeNames: names,
                ExpressionAttributeValues: values,
              },
            },
          ],
          [draft],
        );
      } else {
        await this.ddb.send(
          new UpdateCommand({
            TableName: this.table,
            Key,
            UpdateExpression: `SET ${sets.join(", ")}`,
            ConditionExpression: condition,
            ExpressionAttributeNames: names,
            ExpressionAttributeValues: values,
          }),
        );
      }
      return true;
    } catch (err) {
      if (
        err instanceof FeedConflictError ||
        (err as { name?: string }).name === "ConditionalCheckFailedException"
      ) {
        return false;
      }
      throw err;
    }
  }

  /** Mark pending items delivered by `turnId`. Returns the ids actually claimed. */
  async claimInbox(sessionId: string, ids: string[], turnId: string): Promise<string[]> {
    const claimed: string[] = [];
    for (const id of ids) {
      if (
        await this.inboxTransition(
          sessionId,
          id,
          "pending",
          { status: "delivered", deliveredTurnId: turnId },
          undefined,
          (item) => wakeDraft(item, "wake.delivered", { turnId }),
        )
      ) {
        claimed.push(id);
      }
    }
    return claimed;
  }

  /** Undo a claim (the wake turn never started): delivered by `turnId` -> pending again. */
  async releaseInbox(sessionId: string, ids: string[], turnId: string): Promise<void> {
    for (const id of ids) {
      await this.inboxTransition(
        sessionId,
        id,
        "delivered",
        { status: "pending", deliveredTurnId: null },
        { name: "deliveredTurnId", value: turnId },
        (item) => wakeDraft(item, "wake.released", { turnId }),
      );
    }
  }

  /**
   * Give back a wake's items whose turn ended with `not_sent` (ADR zkat313y). Only an item still `delivered` for `turnId` is changed, so an
   * earlier try of the same end, or a drain that claimed the item for another turn since, is left
   * as it is. The item counts the attempt (`unsentAttempts`) and goes back to `pending`, not due
   * before {@link WAKE_UNSENT_DELAYS_MS} of its count has passed (`wake.released`); the attempt
   * that reaches {@link WAKE_UNSENT_MAX_ATTEMPTS} drops it with the reason `not_sent`
   * (`wake.dropped`).
   *
   * Says when the latest of these items is due (`dueAt`, ms), whether this call or an earlier one
   * released it, so that the caller asks for a drain then; null when none of them waits so.
   */
  async releaseUnsentWake(
    sessionId: string,
    ids: string[],
    turnId: string,
  ): Promise<{ released: number; dropped: number; dueAt: number | null }> {
    let released = 0;
    let dropped = 0;
    let dueAt: number | null = null;
    const nowMs = this.now();
    for (const id of ids) {
      const item = await this.getInboxItem(sessionId, id);
      if (!item) {
        continue;
      }
      if (item.status === "delivered" && item.deliveredTurnId === turnId) {
        const attempts = (item.unsentAttempts ?? 0) + 1;
        if (attempts >= WAKE_UNSENT_MAX_ATTEMPTS) {
          if (
            await this.inboxTransition(
              sessionId,
              id,
              "delivered",
              { status: "dropped", dropReason: "not_sent", unsentAttempts: attempts },
              { name: "deliveredTurnId", value: turnId },
              (it) => wakeDraft(it, "wake.dropped", { reason: "not_sent" }),
            )
          ) {
            dropped++;
          }
          continue;
        }
        const delay = WAKE_UNSENT_DELAYS_MS[attempts - 1] ?? 0;
        const notBefore = new Date(nowMs + delay).toISOString();
        if (
          await this.inboxTransition(
            sessionId,
            id,
            "delivered",
            { status: "pending", deliveredTurnId: null, unsentAttempts: attempts, notBefore },
            { name: "deliveredTurnId", value: turnId },
            (it) => wakeDraft(it, "wake.released", { turnId }),
          )
        ) {
          released++;
          dueAt = Math.max(dueAt ?? 0, nowMs + delay);
        }
        continue;
      }
      // Released by an earlier try of this end: it still needs the drain that takes it when due.
      if (item.status === "pending" && (item.unsentAttempts ?? 0) > 0) {
        dueAt = Math.max(dueAt ?? 0, Date.parse(item.notBefore));
      }
    }
    return { released, dropped, dueAt };
  }

  /** Drop pending items with a recorded reason. Returns how many were dropped. */
  async dropInbox(sessionId: string, ids: string[], reason: string): Promise<number> {
    let dropped = 0;
    for (const id of ids) {
      if (
        await this.inboxTransition(
          sessionId,
          id,
          "pending",
          { status: "dropped", dropReason: reason },
          undefined,
          (item) => wakeDraft(item, "wake.dropped", { reason }),
        )
      ) {
        dropped++;
      }
    }
    return dropped;
  }

  /** Merge into a still-pending item (debounce). False when it was drained meanwhile. */
  async mergeInboxItem(
    sessionId: string,
    id: string,
    patch: { deliveryIds: string[]; prompt: string; data: Record<string, unknown> | null },
  ): Promise<boolean> {
    return this.inboxTransition(
      sessionId,
      id,
      "pending",
      { deliveryIds: patch.deliveryIds, prompt: patch.prompt, data: patch.data },
      undefined,
      (item) => wakeDraft(item, "wake.queued", { merged: true }),
    );
  }

  /** Move a still-pending item's due time (ISO-8601). False when it was drained meanwhile. */
  async setInboxNotBefore(sessionId: string, id: string, notBefore: string): Promise<boolean> {
    return this.inboxTransition(sessionId, id, "pending", { notBefore });
  }

  /* ---------------------------- Queued prompts --------------------------- */

  /**
   * Store a prompt the API accepted, under the turn id its caller was given. A prompt sent with
   * whenBusy "queue" waits (`queued`); `claimed` stores it `delivered` instead, for a prompt the
   * caller sends to the bridge itself (to an idle session, or a launch's first turn). False when
   * that id is already stored (a retried call, a command delivered twice): the first write stands.
   */
  async putQueuedPrompt(args: {
    sessionId: string;
    id: string;
    prompt: string;
    sentAs?: PromptSentAs;
    claimed?: boolean;
  }): Promise<boolean> {
    const prompt = await this.spill(
      `prompts/${args.sessionId}`,
      args.prompt,
      INLINE_PROMPT_MAX_BYTES,
    );
    const item: QueuedPromptItem = {
      PK: sessionPk(args.sessionId),
      SK: queuedPromptSk(args.id),
      id: args.id,
      sessionId: args.sessionId,
      prompt: prompt as QueuedPromptItem["prompt"],
      ...this.headOf(prompt, args.prompt),
      status: args.claimed ? "delivered" : "queued",
      queuedAt: this.nowIso(),
      claimedAt: args.claimed ? this.nowIso() : null,
      failReason: null,
      failedAt: null,
      sentAs: args.sentAs ?? "queue",
      ttl: ttlFromNow(QUEUED_PROMPT_TTL_MS, this.now()),
    };
    try {
      await this.ddb.send(
        new PutCommand({
          TableName: this.table,
          Item: item,
          ConditionExpression: "attribute_not_exists(PK)",
        }),
      );
      return true;
    } catch (err) {
      if ((err as { name?: string }).name === "ConditionalCheckFailedException") {
        return false;
      }
      throw err;
    }
  }

  async getQueuedPrompt(sessionId: string, id: string): Promise<QueuedPromptItem | null> {
    const res = await this.ddb.send(
      new GetCommand({
        TableName: this.table,
        Key: { PK: sessionPk(sessionId), SK: queuedPromptSk(id) },
        ConsistentRead: true,
      }),
    );
    return (res.Item as QueuedPromptItem | undefined) ?? null;
  }

  /** A session's queued prompts in the order they were sent (oldest first), whatever their status. */
  async listQueuedPrompts(sessionId: string): Promise<QueuedPromptItem[]> {
    const items: QueuedPromptItem[] = [];
    let start: Record<string, unknown> | undefined;
    do {
      const res = await this.ddb.send(
        new QueryCommand({
          TableName: this.table,
          KeyConditionExpression: "PK = :pk AND begins_with(SK, :p)",
          ExpressionAttributeValues: { ":pk": sessionPk(sessionId), ":p": QUEUED_PROMPT_PREFIX },
          ConsistentRead: true,
          ...(start ? { ExclusiveStartKey: start } : {}),
        }),
      );
      items.push(...((res.Items as QueuedPromptItem[] | undefined) ?? []));
      start = res.LastEvaluatedKey as Record<string, unknown> | undefined;
    } while (start);
    // The turn id is a ULID made when the prompt was sent, but two made in one millisecond are not
    // ordered by it, so the time the record was written comes first.
    return items.sort((a, b) => a.queuedAt.localeCompare(b.queuedAt) || a.id.localeCompare(b.id));
  }

  /** The prompt text of a queued prompt (read back from S3 when it was too large to keep inline). */
  async queuedPromptText(item: QueuedPromptItem): Promise<string> {
    return (await this.resolve(item.prompt)) as string;
  }

  /**
   * Move a queued prompt from one status to another, optionally with a feed event in the same
   * transaction. False when it was not in the `from` status (another writer moved it first).
   */
  private async queuedPromptTransition(
    sessionId: string,
    id: string,
    from: QueuedPromptStatus,
    to: QueuedPromptStatus,
    extra: Record<string, unknown>,
    draft?: FeedDraft,
  ): Promise<boolean> {
    const set: Record<string, unknown> = { status: to, ...extra };
    const names: Record<string, string> = {};
    const values: Record<string, unknown> = { ":from": from };
    const sets: string[] = [];
    for (const [k, v] of Object.entries(set)) {
      names[`#${k}`] = k;
      values[`:${k}`] = v;
      sets.push(`#${k} = :${k}`);
    }
    names["#status"] = "status";
    const update = {
      TableName: this.table,
      Key: { PK: sessionPk(sessionId), SK: queuedPromptSk(id) },
      UpdateExpression: `SET ${sets.join(", ")}`,
      ConditionExpression: "#status = :from",
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values,
    };
    for (let attempt = 1; ; attempt++) {
      try {
        if (draft) {
          await this.feed.transact(await this.ownerOf(sessionId), [{ Update: update }], [draft]);
        } else {
          await this.ddb.send(new UpdateCommand(update));
        }
        return true;
      } catch (err) {
        if (
          err instanceof FeedConflictError ||
          (err as { name?: string }).name === "ConditionalCheckFailedException"
        ) {
          return false;
        }
        // A plain write that meets a transaction on the same item (another writer failing this
        // prompt) is refused with TransactionConflictException, which the SDK does not try again.
        // Nothing was written: go again a few times, and the answer is then the item's real state.
        if (
          draft ||
          (err as { name?: string }).name !== "TransactionConflictException" ||
          attempt >= QUEUED_PROMPT_CONFLICT_ATTEMPTS
        ) {
          throw err;
        }
        await new Promise((r) => setTimeout(r, Math.random() * 20 * 2 ** attempt));
      }
    }
  }

  /** queued -> delivered: the one drain that wins this claim sends the prompt. */
  async claimQueuedPrompt(sessionId: string, id: string): Promise<boolean> {
    return this.queuedPromptTransition(sessionId, id, "queued", "delivered", {
      claimedAt: this.nowIso(),
    });
  }

  /** delivered -> queued: the turn could not start yet, so the prompt keeps its place in the queue. */
  async releaseQueuedPrompt(sessionId: string, id: string): Promise<boolean> {
    return this.queuedPromptTransition(sessionId, id, "delivered", "queued", { claimedAt: null });
  }

  /** delivered -> started: the turn exists. False when it was not delivered (a redelivered command). */
  async startQueuedPrompt(sessionId: string, id: string): Promise<boolean> {
    return this.queuedPromptTransition(sessionId, id, "delivered", "started", {});
  }

  /**
   * queued or delivered -> failed, with `prompt.failed` on the change feed in the same
   * transaction. False when the prompt was neither (it started, or already failed).
   */
  async failQueuedPrompt(
    sessionId: string,
    id: string,
    args: { reason: PromptFailReason; source: FeedSource; sentAs?: PromptSentAs },
  ): Promise<boolean> {
    const draft: FeedDraft = {
      sessionId,
      pr: null,
      type: "prompt.failed",
      source: args.source,
      payload: { turnId: id, ...promptFailedHow(args.sentAs), reason: args.reason },
    };
    const extra = { failReason: args.reason, failedAt: this.nowIso() };
    for (const from of ["queued", "delivered"] as const) {
      if (await this.queuedPromptTransition(sessionId, id, from, "failed", extra, draft)) {
        return true;
      }
    }
    return false;
  }

  /* ------------------------- Unmatched GitHub deliveries ----------------- */

  async putUnmatched(item: Omit<UnmatchedItem, "PK" | "SK" | "ttl">): Promise<void> {
    const full: UnmatchedItem = {
      ...item,
      PK: GH_UNMATCHED_PK,
      SK: `${item.receivedAt}#${item.deliveryId}`,
      ttl: ttlFromNow(EVENT_TTL_MS, this.now()),
    };
    await this.ddb.send(new PutCommand({ TableName: this.table, Item: full }));
  }

  /** Newest unmatched deliveries first. */
  async listUnmatched(limit: number): Promise<UnmatchedItem[]> {
    const res = await this.ddb.send(
      new QueryCommand({
        TableName: this.table,
        KeyConditionExpression: "PK = :pk",
        ExpressionAttributeValues: { ":pk": GH_UNMATCHED_PK },
        ScanIndexForward: false,
        Limit: limit,
      }),
    );
    return (res.Items as UnmatchedItem[] | undefined) ?? [];
  }

  /* ------------------------- Handled commands --------------------------- */

  /**
   * Whether the consumer handled a command with this id before. The command queue drops a repeat
   * for five minutes; after that only this record tells the consumer the command is a repeat, for
   * the commands that leave no row of their own (a rejected cancel, a steer).
   */
  async commandHandled(commandId: string): Promise<boolean> {
    const res = await this.ddb.send(
      new GetCommand({
        TableName: this.table,
        Key: { PK: commandPk(commandId), SK: SINGLETON_SK },
        ConsistentRead: true,
      }),
    );
    return res.Item !== undefined;
  }

  /** Record that a command was handled, for as long as an idempotency key is promised. */
  async markCommandHandled(commandId: string, sessionId: string): Promise<void> {
    await this.ddb.send(
      new PutCommand({
        TableName: this.table,
        Item: {
          PK: commandPk(commandId),
          SK: SINGLETON_SK,
          sessionId,
          handledAt: this.nowIso(),
          ttl: ttlFromNow(IDEMPOTENCY_TTL_MS, this.now()),
        },
      }),
    );
  }

  /* ----------------------------- Idempotency ----------------------------- */

  async putIdempotency(
    sub: string,
    key: string,
    response: Record<string, unknown>,
    fingerprint?: string,
  ): Promise<void> {
    const item: IdempotencyItem = {
      PK: idempotencyPk(sub, key),
      SK: SINGLETON_SK,
      response,
      ...(fingerprint !== undefined ? { fingerprint } : {}),
      ttl: ttlFromNow(IDEMPOTENCY_TTL_MS, this.now()),
    };
    await this.ddb.send(
      new PutCommand({
        TableName: this.table,
        Item: item,
        ConditionExpression: "attribute_not_exists(PK)",
      }),
    );
  }

  /** The stored result, strongly consistent: a retry right after a success must see it. */
  async getIdempotency(sub: string, key: string): Promise<IdempotencyItem | null> {
    const res = await this.ddb.send(
      new GetCommand({
        TableName: this.table,
        Key: { PK: idempotencyPk(sub, key), SK: SINGLETON_SK },
        ConsistentRead: true,
      }),
    );
    return (res.Item as IdempotencyItem | undefined) ?? null;
  }

  /** The reservation on a key, strongly consistent; null when none is held. */
  async getIdempotencyReservation(
    sub: string,
    key: string,
  ): Promise<IdempotencyReservationItem | null> {
    const res = await this.ddb.send(
      new GetCommand({
        TableName: this.table,
        Key: { PK: idempotencyPk(sub, key), SK: RESERVATION_SK },
        ConsistentRead: true,
      }),
    );
    return (res.Item as IdempotencyReservationItem | undefined) ?? null;
  }

  /**
   * Take the key for one call. Succeeds when nothing holds it, or when the reservation there has
   * run out and was made for the same request (`fingerprint`). A takeover keeps the ids of the call
   * that died (`recovered`), so it finishes what that call began under the same ids.
   *
   *  - `reserved`: this call holds the key under `owner` and runs.
   *  - `held`: another call holds it and is still within its time (or is storing its result right
   *    now: DynamoDB refuses a plain write on an item that is part of a running transaction).
   *  - `mismatch`: the key is held, open or run out, for a different request.
   *  - `vanished`: the holder released it between the write and the read; try again.
   */
  async reserveIdempotency(
    sub: string,
    key: string,
    args: { owner: string; fingerprint: string; ids: readonly string[] },
  ): Promise<
    | { outcome: "reserved"; ids: string[]; recovered: boolean; effect?: Record<string, unknown> }
    | { outcome: "held" | "mismatch" | "vanished" }
  > {
    const now = this.now();
    try {
      const res = await this.ddb.send(
        new UpdateCommand({
          TableName: this.table,
          Key: { PK: idempotencyPk(sub, key), SK: RESERVATION_SK },
          UpdateExpression:
            "SET #owner = :owner, #fp = :fp, #exp = :exp, #ids = if_not_exists(#ids, :ids), #ttl = :ttl, #from = if_not_exists(#owner, :fresh)",
          ConditionExpression: "attribute_not_exists(PK) OR #exp <= :now AND #fp = :fp",
          ExpressionAttributeNames: {
            "#owner": "owner",
            "#fp": "fingerprint",
            "#exp": "expiresAt",
            "#ids": "ids",
            "#ttl": "ttl",
            "#from": "takenFrom",
          },
          ExpressionAttributeValues: {
            ":owner": args.owner,
            ":fresh": FRESH_KEY,
            ":fp": args.fingerprint,
            ":exp": now + IDEMPOTENCY_RESERVATION_MS,
            ":ids": [...args.ids],
            ":now": now,
            // As long as a result lives: DynamoDB may delete an item any time after its ttl, and
            // with it the ids a retry of a dead call must reuse. `expiresAt` alone says when a
            // retry may take the key over.
            ":ttl": ttlFromNow(IDEMPOTENCY_TTL_MS, now),
          },
          ReturnValues: "ALL_OLD",
        }),
      );
      const old = res.Attributes as Partial<IdempotencyReservationItem> | undefined;
      const had = old?.owner !== undefined;
      return {
        outcome: "reserved",
        ids: had && Array.isArray(old?.ids) ? old.ids : [...args.ids],
        recovered: had,
        ...(had && old?.effect ? { effect: old.effect } : {}),
      };
    } catch (err) {
      const name = (err as { name?: string }).name;
      if (name === "TransactionConflictException") {
        // The call that holds the key is storing its result in a transaction on this very item;
        // DynamoDB refuses a plain write meanwhile. Look again after the poll interval.
        return { outcome: "held" };
      }
      if (name !== "ConditionalCheckFailedException") {
        throw err;
      }
    }
    const held = await this.getIdempotencyReservation(sub, key);
    if (held === null) {
      return { outcome: "vanished" };
    }
    if (held.owner === args.owner) {
      // Our own write, sent again by the SDK after the answer to the first was lost: the second
      // fails its condition against the item the first wrote. That write recorded on the item who
      // it took the key from (`takenFrom`, set by the same update from the item as it was), so
      // nothing is inferred from ids (a call with none, such as a link, has `[]` either way) or
      // from a recorded effect (a call that died before its write has none). An item written
      // before the field existed has none: read as a takeover when the ids differ, as before.
      const recovered =
        held.takenFrom !== undefined
          ? held.takenFrom !== FRESH_KEY
          : !(held.ids.length === args.ids.length && held.ids.every((id, i) => id === args.ids[i]));
      return {
        outcome: "reserved",
        ids: [...held.ids],
        recovered,
        ...(recovered && held.effect ? { effect: held.effect } : {}),
      };
    }
    return { outcome: held.fingerprint === args.fingerprint ? "held" : "mismatch" };
  }

  /**
   * Store the call's result and release its reservation in one transaction, both conditional on
   * the owner's token. False when the call lost the key (a retry took it over after it ran out, or
   * a result is already stored): nothing is written, and the result that stands is not touched.
   *
   * DynamoDB also cancels a transaction for reasons that say nothing about the key (throttling,
   * a conflicting transaction, provisioned throughput). Those throw, and the caller may try again:
   * only a failed condition (`ConditionalCheckFailed`) means the key was lost. The SDK gives a
   * transaction a `ClientRequestToken` of its own (an idempotency token in the API model), so a
   * request it sends again after a lost answer is not a second write.
   */
  async completeIdempotency(
    sub: string,
    key: string,
    owner: string,
    response: Record<string, unknown>,
    fingerprint: string,
  ): Promise<boolean> {
    const pk = idempotencyPk(sub, key);
    const item: IdempotencyItem = {
      PK: pk,
      SK: SINGLETON_SK,
      response,
      fingerprint,
      ttl: ttlFromNow(IDEMPOTENCY_TTL_MS, this.now()),
    };
    try {
      await this.ddb.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: this.table,
                Item: item,
                ConditionExpression: "attribute_not_exists(PK)",
              },
            },
            {
              Delete: {
                TableName: this.table,
                Key: { PK: pk, SK: RESERVATION_SK },
                ConditionExpression: "#owner = :owner",
                ExpressionAttributeNames: { "#owner": "owner" },
                ExpressionAttributeValues: { ":owner": owner },
              },
            },
          ],
        }),
      );
      return true;
    } catch (err) {
      const e = err as {
        name?: string;
        CancellationReasons?: Array<{ Code?: string } | undefined>;
      };
      if (
        e.name === "TransactionCanceledException" &&
        e.CancellationReasons?.some((r) => r?.Code === "ConditionalCheckFailed")
      ) {
        return false;
      }
      throw err;
    }
  }

  /** Release a reservation so a retry runs at once. False when the call no longer held it. */
  async releaseIdempotency(sub: string, key: string, owner: string): Promise<boolean> {
    try {
      await this.ddb.send(
        new DeleteCommand({
          TableName: this.table,
          Key: { PK: idempotencyPk(sub, key), SK: RESERVATION_SK },
          ConditionExpression: "#owner = :owner",
          ExpressionAttributeNames: { "#owner": "owner" },
          ExpressionAttributeValues: { ":owner": owner },
        }),
      );
      return true;
    } catch (err) {
      if ((err as { name?: string }).name === "ConditionalCheckFailedException") {
        return false;
      }
      throw err;
    }
  }
}

function encodeCursor(json: string): string {
  return Buffer.from(json, "utf8").toString("base64url");
}

function decodeCursor(cursor: string): string {
  return Buffer.from(cursor, "base64url").toString("utf8");
}

/**
 * How a failed prompt was sent, as `prompt.failed` and `turn.failed` say it: `whenBusy` for a
 * prompt (`queue` when the row predates the field), `launch: true` for a launch's first turn.
 */
export function promptFailedHow(
  sentAs: PromptSentAs | undefined,
): { whenBusy: "queue" | "steer" | "reject" } | { launch: true } {
  return sentAs === "launch" ? { launch: true } : { whenBusy: sentAs ?? "queue" };
}
