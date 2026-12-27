/**
 * Item shapes stored in the single DynamoDB table. Field names match the data
 * model in the spec; TTL fields are unix-epoch seconds; `version` is the
 * optimistic-lock counter on the session META item.
 */

import type { SessionStatus, TurnStatus } from "../domain.ts";
import type { FeedSource } from "../schemas/feed.ts";

/** Pointer to a value spilled to S3 when it exceeds the inline threshold. */
export interface S3Pointer {
  s3: true;
  bucket: string;
  key: string;
  bytes: number;
}

export interface SessionMetaItem {
  PK: string; // SESSION#<id>
  SK: "META";
  id: string; // our ULID
  kiroSessionId: string | null;
  title: string | null;
  repos: string[];
  agent: string | null;
  mode: string | null;
  model: string | null;
  effort: string | null;
  status: SessionStatus;
  activeTurnId: string | null;
  eventSeq: number;
  createdBy: string; // Cognito sub
  createdAt: string;
  updatedAt: string;
  version: number; // optimistic lock
  GSI1PK: string; // USER#<sub>
  GSI1SK: string; // updatedAt
  /**
   * An automatic close (autoCloseOnMerge) was due while prompts were still queued, so it waits:
   * once the queue is empty the close is decided again. Absent or false: nothing is owed.
   */
  closeAfterQueue?: boolean;
  /**
   * With `closeAfterQueue`: the turn the owed close was decided after, written in the same write as
   * the flag by {@link Repository.markCloseOwed} and removed with it by
   * {@link Repository.takeOwedClose}. The settle that decides again sends it as `sinceTurnId`, so
   * the harvest takes every turn since that one. A second close put off while one is owed keeps the
   * first (the earliest, so the widest harvest). Absent on a flag from before this field: the
   * decision is then asked as it was, for the turn that settled alone.
   */
  closeAfterTurnId?: string;
  /**
   * Why the session is `deleted`, when not because its owner deleted it: `external` means Kiro said
   * the session no longer exists (deleted in the Kiro Web console, for instance) and kiro-remote
   * closed its own record. `unconfirmed` means the delete was ours but Kiro never confirmed it: the
   * login has no usable key, or the attempts failed for 24 hours (ADR 25z69sk5), so the session may
   * live on in Kiro. Absent: deleted by the owner and confirmed by Kiro, or not deleted.
   */
  deletedReason?: "external" | "unconfirmed";
  /**
   * The turn that was running when the session was deleted, written with `deleted` in the same
   * write (so it is the turn the delete interrupted, read at the version it replaced). It stays on
   * the deleted row, for whoever finds the session deleted to end that turn if the delete did not
   * get to it. Never shown to clients: a deleted session's `activeTurnId` is null.
   */
  deletedTurnId?: string;
  /**
   * When a delete was accepted for the session (ISO-8601), beside the status, which goes on telling
   * what the session does (ADR tdqj4fjt). Written once, by {@link Repository.markDeleteRequested}
   * and by nothing else: no patch carries it, a second write leaves the first time, a deleted
   * session refuses it, and nothing changes or clears it. A write that gives a marked session an
   * `activeTurnId` is refused (`deleting`), so no turn starts after the mark. Not shown to clients
   * in this version. Absent: no delete was accepted, which is every record from before it existed.
   */
  deleteRequestedAt?: string;
  /**
   * The turn the session last started: the repository sets it in the same write that gives
   * `activeTurnId` a value (a launch's, a prompt's or a wake's turn), so no caller can forget it,
   * and nothing clears it, so it stays when the turn ends. A later automatic close names the turn
   * it was decided after and is carried out only while that is still this one. Not shown to
   * clients. Absent on a record from before it existed, and on a session that never started a turn.
   */
  lastTurnId?: string;
}

/**
 * A queued prompt's status. `queued`: waiting for the turn in front of it. `delivered`: claimed (by
 * a drain, or by the API for a prompt to an idle session) and sent to the bridge as a prompt or
 * launch command; its turn has not started yet. `started`: its turn exists (same id) and runs or
 * ran. `failed`: it will not run, `failReason` says why.
 */
export type QueuedPromptStatus = "queued" | "delivered" | "started" | "failed";

/**
 * How a prompt on the queue was sent: with whenBusy `queue`, `steer` or `reject`, or as a launch's
 * first turn (`launch`). Decides what the bridge does when the session is busy as the prompt is
 * about to start (`reject` fails, the others wait on the queue).
 */
export type PromptSentAs = "queue" | "steer" | "reject" | "launch";

/**
 * PK SESSION#<id>, SK QPROMPT#<turn id>: a prompt the API accepted for a session, and the turn id it
 * runs under, from the moment the call returned until its turn started or it failed.
 */
export interface QueuedPromptItem {
  PK: string;
  SK: string;
  /** The turn id returned to the caller; the turn runs under it. */
  id: string;
  sessionId: string;
  prompt: string | S3Pointer;
  status: QueuedPromptStatus;
  queuedAt: string;
  /** When a drain claimed it (status `delivered`); null before. */
  claimedAt: string | null;
  /** Why it failed (status `failed`), a PromptFailReason (schemas/feed.ts); null otherwise. */
  failReason: string | null;
  failedAt: string | null;
  /** How it was sent. Absent on rows written before it existed: read as `queue`. */
  sentAs?: PromptSentAs;
  /**
   * The first `PROMPT_HEAD_CHARS` (repo/text.ts) characters of `prompt`, kept only when `prompt` is a
   * pointer to S3, so the view can say what was asked without reading the object at every poll.
   * Absent on rows written before it existed (the view then reads the start of the object).
   */
  promptHead?: string;
  ttl: number;
}

/** Why a turn started. `github` turns carry the webhook delivery ids that caused them. */
export interface TurnTrigger {
  source: "user" | "github";
  deliveryIds: string[];
  /** Inbox item ids folded into this turn (wake turns only). */
  inboxIds?: string[];
  /** True when the session should be deleted once this turn completes (autoCloseOnMerge). */
  autoClose?: boolean;
}

export interface TurnItem {
  PK: string; // SESSION#<id>
  SK: string; // TURN#<ulid>
  id: string;
  sessionId: string;
  prompt: string | S3Pointer;
  status: TurnStatus;
  stopReason: string | null;
  startedAt: string | null;
  endedAt: string | null;
  /** Metering stored exactly as given by turn_completion, or null. Never estimated. */
  metering: Record<string, unknown> | null;
  /** Why this turn started. Absent on turns written before triggers existed (read as user). */
  trigger?: TurnTrigger;
  /** The start of `prompt`, kept when it is a pointer to S3 (see {@link QueuedPromptItem.promptHead}). */
  promptHead?: string;
  /**
   * Whether the turn's prompt reached Kiro, as the bridge knows it (ADR 8kq404jn, what is stored for a
   * turn before its prompt is sent). A turn row is written `not_sent`; the worker changes it to
   * `sending` right before it sends the prompt, together with `turnOrdinal`. A row that says
   * `not_sent` (or no row at all) is a prompt Kiro never got. A row that says `sending` may have
   * been sent. Absent on a row written by a worker of the version before: nothing is known then.
   */
  sendState?: TurnSendState;
  /**
   * The turn's 1-based place among the turns of Kiro's history (the number of `turn_start` markers
   * in the load replay before the prompt, plus one; 1 for a launch). Set with `sendState: "sending"`;
   * a catch-up looks for the turn at this place.
   */
  turnOrdinal?: number;
  /** When `sendState` became `sending`. ISO-8601. */
  sendingAt?: string;
}

/** See {@link TurnItem.sendState}. */
export type TurnSendState = "not_sent" | "sending";

export type PrState = "open" | "closed" | "merged" | "unknown";
export type LinkMethod = "harvest" | "trailer" | "manual";

/** PK GHPR#<owner>/<repo>#<n>, SK LINK: the PR -> session link (a PR links to at most one session). */
export interface PrLinkItem {
  PK: string;
  SK: "LINK";
  /** owner/repo#n */
  pr: string;
  repo: string; // owner/repo
  number: number;
  sessionId: string;
  linkedBy: LinkMethod;
  linkedAt: string;
  prState: PrState;
  headSha: string | null;
  /** The PR's base branch, when known (refreshed from pull_request payloads). */
  baseRef?: string | null;
  /** GSI1: all links of a repo (see ghRepoGsi1Pk). Absent on links written before the index existed. */
  GSI1PK?: string;
  GSI1SK?: string;
  /** GSI2 (the sweep's index, see SWEEP_LINK_PK): present while the PR is open or not known yet. */
  GSI2PK?: string;
  GSI2SK?: string;
}

/** PK SESSION#<id>, SK LINK#<owner>/<repo>#<n>: the reverse lookup. */
export interface SessionLinkItem {
  PK: string;
  SK: string;
  pr: string;
  repo: string;
  number: number;
  sessionId: string;
  linkedBy: LinkMethod;
  linkedAt: string;
}

/** Who registered a wait. A later source (an ark issue's depends-on link) adds a value here. */
export type WaitSource = "mcp" | "rest" | "trailer";

/**
 * PK SESSION#<id>, SK WAIT#<owner>/<repo>#<n>: the session waits for that pull request to merge
 * or close. Not a link: the PR may belong to another session, or to none, and may be in a repo
 * the session does not use. GSI1 lists the sessions waiting for a PR.
 */
export interface PrWaitItem {
  PK: string;
  SK: string;
  sessionId: string;
  /** The awaited PR, owner/repo#n, lower-cased. */
  pr: string;
  repo: string; // owner/repo, lower-cased
  number: number;
  source: WaitSource;
  createdAt: string;
  GSI1PK: string; // GHWAIT#<pr>
  GSI1SK: string; // <sessionId>
  /** GSI2 (the sweep's index, see SWEEP_WAIT_PK). Absent on waits written before the index existed. */
  GSI2PK?: string;
  GSI2SK?: string;
}

/**
 * PK GHBASE#<owner>/<repo>#<branch>, SK TIP: the tip of a base branch as the last check of it saw
 * it, so the sweep can tell that a base moved while no webhook said so. It is bookkeeping, not
 * state a reader of the change feed follows.
 */
export interface BaseTipItem {
  PK: string;
  SK: "TIP";
  repo: string;
  base: string;
  /** The sha of the merge that last moved the branch, hex. */
  sha: string;
  /** The PR that merge belonged to, or null (a push). */
  afterPr: number | null;
  checkedAt: string;
}

export type DeliveryStatus = "received" | "processed" | "unmatched" | "ignored" | "failed";

/** PK GHDLV#<delivery id>, SK A: dedupe marker + the raw delivery (S3 pointer when large). */
export interface DeliveryItem {
  PK: string;
  SK: "A";
  deliveryId: string;
  event: string;
  action: string | null;
  repo: string | null;
  receivedAt: string;
  status: DeliveryStatus;
  /** The raw request body, or a pointer to it when over the inline threshold. */
  body: string | S3Pointer;
  ttl: number;
}

export type InboxStatus = "pending" | "delivered" | "dropped";

/** PK SESSION#<id>, SK INBOX#<ulid>: one typed wake item waiting for the session to be idle. */
export interface InboxItem {
  PK: string;
  SK: string;
  id: string; // the ulid
  sessionId: string;
  source: "github";
  /** First delivery that produced this item. */
  deliveryId: string;
  /** Every delivery folded into this item (debounce merge). */
  deliveryIds: string[];
  kind: string;
  /** Merge key: items with the same key and kind inside the debounce window merge. */
  key: string;
  prompt: string;
  /** Structured data the producer needs to re-render the prompt on merge. */
  data: Record<string, unknown> | null;
  createdAt: string;
  /** Not drained before this time (debounce). ISO-8601. */
  notBefore: string;
  status: InboxStatus;
  dropReason: string | null;
  deliveredTurnId: string | null;
  autoClose: boolean;
  /** What caused the wake (the change feed's `source`). Absent on items written before the feed. */
  origin?: FeedSource;
  /**
   * How many turns were claimed for this item and ended with `not_sent`
   * (`Repository.releaseUnsentWake`). Absent on an item that never had one.
   */
  unsentAttempts?: number;
  ttl: number;
}

/** PK GHUNMATCHED, SK <ts>#<delivery id>: a delivery for an allowed repo with no linked session. */
export interface UnmatchedItem {
  PK: string;
  SK: string;
  deliveryId: string;
  event: string;
  action: string | null;
  repo: string;
  number: number | null;
  sender: string | null;
  receivedAt: string;
  url: string | null;
  ttl: number;
}

export interface EventItem {
  PK: string; // SESSION#<id>
  SK: string; // EVT#<padded seq>
  seq: number;
  turnId: string | null;
  ts: string;
  type: string;
  rawType: string;
  replay: boolean;
  payload: unknown | S3Pointer;
  ttl: number;
}

export interface PermItem {
  PK: string; // SESSION#<id>
  SK: string; // PERM#<requestId>
  requestId: string;
  toolCallId: string;
  toolCall: Record<string, unknown>;
  options: unknown[];
  consent: Record<string, unknown> | null;
  status: "pending" | "answered" | "expired";
  answer: Record<string, unknown> | null;
  ttl: number;
}

export interface CapsItem {
  PK: "CONFIG";
  SK: "CAPS";
  /** Latest redacted initialize result. */
  initializeResult: Record<string, unknown>;
  extensionMethods: string[];
  configOptions: unknown[];
  modes: unknown[];
  updatedAt: string;
}

export interface ModelsItem {
  PK: "CONFIG";
  SK: "MODELS";
  models: string[];
  /** "config_option" or "cli_list_models" so callers know the source. */
  source: string;
  updatedAt: string;
}

export interface OAuthTxItem {
  PK: string; // OAUTH#TX#<id>
  SK: "A";
  data: Record<string, unknown>;
  ttl: number;
}

export interface OAuthCodeItem {
  PK: string; // OAUTH#CODE#<sha256(code)>
  SK: "A";
  /** KMS-encrypted token set (ciphertext only; never plaintext). */
  encryptedTokens: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  ttl: number;
}

export interface OAuthCimdItem {
  PK: string; // OAUTH#CIMD#<sha256(client_id)>
  SK: "A";
  document: Record<string, unknown>;
  ttl: number;
}

/**
 * A dynamically-registered OAuth client (RFC 7591). `ttl` is set 180 days out at
 * registration and extended when the client is used. Items registered before
 * `ttl` existed have none and never expire; they are left as they are.
 */
export interface RegisteredClientItem {
  PK: string; // CLIENT#<client_id>
  SK: "A";
  clientId: string;
  clientName: string | null;
  redirectUris: string[];
  grantTypes: string[];
  responseTypes: string[];
  tokenEndpointAuthMethod: string;
  createdAt: number;
  /** Unix epoch seconds. Absent on registrations made before the TTL existed. */
  ttl?: number;
}

/**
 * The claim on an idempotency key while its call runs. A separate item (`SK` "R") from the stored
 * result (`SK` "A"), so a version that does not know reservations never reads one as a response.
 */
export const FRESH_KEY = "-";

export interface IdempotencyReservationItem {
  PK: string; // IDEMP#<sub>#<key>
  SK: "R";
  /** Random token of the call that holds the key; storing the result and releasing need it. */
  owner: string;
  fingerprint: string;
  /** Epoch milliseconds after which the call that took the key is dead and a retry may take over. */
  expiresAt: number;
  /** Ids the call mints (session, turn, command), kept for whoever takes the key over. */
  ids: string[];
  /**
   * The owner this call's write took the key over from, or {@link FRESH_KEY} when the key was free.
   * Set by the same update that sets `owner`, from the item as it was before the write, so a write
   * the SDK sends again after a lost answer finds on the item whether it was a takeover. Absent on
   * an item written before the field existed (a version that does not know it leaves it alone).
   */
  takenFrom?: string;
  /**
   * What the call's write recorded, in the transaction of the write itself (a link, an unlink, a
   * wait, a removed wait): the answer the call gives. A retry that takes the key over finds it and
   * knows the write is its own. A version that does not know the field leaves it alone.
   */
  effect?: Record<string, unknown>;
  ttl: number;
}

export interface IdempotencyItem {
  PK: string; // IDEMP#<sub>#<key>
  SK: "A";
  response: Record<string, unknown>;
  /**
   * SHA-256 (hex) of the request that produced `response`. Absent on entries
   * stored before fingerprints existed; those match any replay until they expire.
   */
  fingerprint?: string;
  ttl: number;
}
