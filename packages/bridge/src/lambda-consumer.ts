/**
 * The bridge consumer: an AWS Lambda SQS handler that drives cloud sessions
 * over ACP against the bundled KAS engine ({@link KasEngine}), using the
 * {@link CloudSession} persistence/state primitives for durable events and
 * session state.
 *
 * WHY THE ENGINE IS STARTED DIRECTLY
 * The Kiro CLI cannot start its engine inside Lambda (`prctl(PR_SET_PDEATHSIG)`
 * fails with EPERM), so the Lambda image carries the unpacked engine and this
 * consumer spawns it itself. The turn runs in Kiro's cloud sandbox; the engine
 * only relays `session/update` notifications. One engine process is started
 * and stopped per command or catch-up run (Lambda freezes children between
 * invocations), and a remote `session/load` needs no local state, so any
 * container can serve any session.
 *
 * COMMANDS (the FIFO command queue)
 *  - launch: `initialize` + cloud-sandbox `session/new`, then the first turn.
 *  - prompt: remote `session/load` (its replay is history and is not
 *    recorded), then `session/prompt`.
 *  - delete: remote `session/delete`, then mark the row deleted only when Kiro has confirmed it (a
 *    `session/delete` that succeeds, or a `session/load` that says the session does not exist); until
 *    then it is tried again, and after 24 hours or for a login with no usable key the row is closed as
 *    `unconfirmed`.
 * Each turn's live updates are normalized, coalesced and appended to the event
 * log. The session META is re-read at the start of every command, because
 * another container (or a catch-up) may have moved the session on.
 *
 * DETACH + CATCH-UP (a Lambda durable execution)
 * A Lambda invocation ends at its timeout, but a cloud turn may run longer.
 * When the remaining time falls below {@link DETACH_MARGIN_MS} the consumer
 * flushes what it has, stops the engine (the cloud turn keeps running), leaves
 * META `running`, and starts ONE durable execution of the catch-up function
 * (catch-up-durable.ts) with a {@link CatchUpMessage} payload; the execution
 * name is derived from the turn, so a repeated start is a no-op. The
 * execution repeats {@link LambdaConsumer.catchUpOnce} and a wait: a round
 * loads the remote session, appends the replayed events the log does not hold
 * yet ({@link planCatchUp}), and either settles the turn (the replay reached
 * `turn_end`) or reports it pending. A turn still unfinished
 * {@link CATCH_UP_MAX_AGE_MS} after detaching is failed.
 * While META stays `running`, a mid-turn steer command or cancel is rejected exactly as
 * before (the API no longer sends one for a prompt: it refuses a steer for a busy session
 * itself, and a prompt steer that finds the session busy only because it raced is queued).
 * A `whenBusy=queue` prompt is not rejected either: it is kept on the session's queue
 * (see QUEUED PROMPTS) and the settle of the turn starts it.
 *
 * QUEUED PROMPTS (service/queue.ts in core)
 * The API stores a `whenBusy=queue` prompt as a `QPROMPT#<turn id>` item and
 * sends a prompt command. Because a turn runs inside the invocation that
 * started it, that command is delivered only after the turn ended or detached,
 * so it usually finds the session `running`. The consumer makes sure the item
 * exists and asks the settler to drain: the oldest queued prompt is claimed and
 * sent back as a prompt command with `queued: true` (whenBusy=reject), which
 * starts it only from the claimed state, and gives it back when the session is
 * not idle. Every settle drains again, so prompts run one at a time, in order,
 * once. A prompt that cannot run fails visibly (turn.failed on the event log,
 * prompt.failed on the change feed). An automatic close (a `delete` command
 * from the webhook) is put off while prompts are queued and owed (META
 * `closeAfterQueue`); a delete from the caller first fails each of them.
 *
 * WAKE TURNS (GitHub, and any later producer)
 * A prompt command may carry a `trigger` (see TurnTrigger): a wake turn that
 * `drainInbox` enqueued for pending inbox items. It always has
 * `whenBusy=reject`; if the session turns out not to be idle, the items are
 * released back to pending instead of being lost. Every point where a turn
 * settles goes through ONE helper (TurnSettler.settled in settle.ts), which
 * closes the TURN# row, harvests PR links, and drains the inbox.
 *
 * A DELETED SESSION STAYS DELETED
 * A worker that finishes after its session was deleted (a turn it followed, a catch-up round, a
 * launch that was starting its sandbox) learns it from the repository's write, which refuses to
 * change a deleted session (`Repository.updateSession`), or from a read just before the write.
 * It then stops: no settle, harvest, drain or automatic close, no event or metric that says the
 * turn failed or completed, one info line (`turn_finished_after_delete`), and its runtime is
 * forgotten as after a delete ({@link LambdaConsumer.finishedAfterDelete}). The turn row's first
 * ending stands, so a turn that was running when the delete landed ended as failed
 * (`session_deleted`, or `session_deleted_externally`) and stays so.
 *
 * A MARKED SESSION (docs/design/delete-during-a-turn.md, ADR tdqj4fjt)
 * A delete that was accepted is a time on the session, `deleteRequestedAt`, beside the status. The
 * worker that follows a turn reads it every {@link MARK_POLL_MS} (a third contender of the race in
 * {@link LambdaConsumer.runTurn}) and, when it is there, writes the events it holds, stops its engine
 * and returns: no settle, harvest, drain or catch-up. The session stays `running` with its
 * `activeTurnId`, and the delete command behind it on the queue ends the turn and the session. A
 * catch-up round that finds the mark stops the same way. A turn that ends by itself when the worker
 * looks stays `completed`. The one read ({@link LambdaConsumer.readMark}) counts a failed read as
 * "no mark". A caller's delete writes the mark when it is missing, before it asks Kiro, and a delete
 * that finds the mark is never put off, whatever its source.
 *
 * NOTHING STARTS IN A MARKED SESSION (DL-7, DL-11, DL-26)
 * Before a turn runs the worker reads the mark three times ({@link LambdaConsumer.markedBefore}):
 * before `session/new`, before `session/load` and right before the prompt is sent. When one finds it
 * the turn does not start ({@link LambdaConsumer.stopForDeleting}); a read that fails is logged and the
 * work goes on. A launch whose write of the first turn is refused for the mark (it landed while
 * `session/new` ran) stores the Kiro id alone and leaves that Kiro session to the delete command, or
 * deletes it itself when that write fails too ({@link LambdaConsumer.keepKiroSessionForDelete}).
 *
 * A TURN WHOSE PROMPT KIRO NEVER GOT (ADR 8kq404jn, ADR zkat313y)
 * A turn is given to the session (`beginResume`, or a launch's first write), then its row is written
 * once, `not_sent`, then the worker loads the session, and right before the prompt it records
 * `sending` on the row with the turn's place in Kiro's history ({@link CloudSession.markPromptSending}).
 * A command that carries a turn id reads the row first: a turn that has a row is never started
 * again, and what its end left undone is finished ({@link LambdaConsumer.finishRecordedTurn}).
 * A command that is delivered again and finds its turn active reads the row
 * ({@link LambdaConsumer.catchUpLeftover}): an ended row is finished at once; no row, or
 * `not_sent`, is a prompt Kiro never got, and the turn ends once as failed with `not_sent`
 * ({@link LambdaConsumer.endUnsentTurn}); `sending` is caught up at the recorded place; a row
 * without the field comes from a worker of the version before and is caught up as it was then. A
 * wake's items whose turn was not sent go back to pending for a bounded retry: six tries over 29
 * minutes, then dropped with `not_sent`.
 *
 * AN AUTOMATIC CLOSE (design 5.4, {@link LambdaConsumer.carryOutClose})
 * A `delete` command with source `webhook` names the turn it was decided after (`afterTurnId`) and
 * does not end a turn. It writes the mark only when the session is idle, that turn is still the
 * last one and no prompt is queued (the first two are conditions of the write itself). A turn that
 * runs or a queued prompt puts it off (`closeAfterQueue`, written while the session is still in
 * the status that was found, and not over a mark); the settle of that turn decides again. A later
 * turn that has ended sends the decision to the GitHub consumer again, for the last turn. The
 * pending wakes are dropped when the close is carried out (`auto_closed`), not before.
 *
 * OUTCOME HANDLING
 *  - An {@link UnsupportedCloudOperationError} is PERMANENT: log a warning,
 *    persist a client-visible rejection event, and ack the record (`adopt` is
 *    rejected this way).
 *  - A genuine TRANSIENT error returns the record id in
 *    {@link SQSBatchResponse.batchItemFailures} so the event-source mapping
 *    (ReportBatchItemFailures) retries only that message.
 */

import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { LambdaClient } from "@aws-sdk/client-lambda";
import { S3Client } from "@aws-sdk/client-s3";
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { SQSClient } from "@aws-sdk/client-sqs";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import {
  type Command,
  type CommandQueue,
  DELETE_RESEND_AFTER_MS,
  DELETE_RETRY_MAX_WAIT_MS,
  DELETE_RETRY_MIN_WAIT_MS,
  DELETE_RETRY_WINDOW_MS,
  type EventItem,
  type FeedSource,
  failOpenQueuedPrompts,
  failQueuedPrompt,
  type GithubQueue,
  isLockedStatus,
  type NormalizedEvent,
  normalizeUpdate,
  openQueuedPrompts,
  RECONCILE_MAX_SESSIONS,
  Repository,
  type SessionInputs,
  type SessionMetaItem,
  type SessionWrite,
  SqsCommandQueue,
  SqsGithubQueue,
  sessionPk,
  type TurnSend,
  type TurnTrigger,
  turnSk,
  type UnsentTurnEnd,
} from "@nikovirtala/kiro-remote-core";
import { ulid } from "ulid";
import {
  CATCH_UP_MAX_AGE_MS,
  type CatchUpMessage,
  type CatchUpResult,
  type CatchUpScheduler,
  countTurnStarts,
  planCatchUp,
} from "./catch-up.ts";
import { LambdaCatchUpScheduler } from "./catch-up-scheduler.ts";
import {
  type CloudLaunchArgs,
  CloudSession,
  createRuntime,
  type SessionRuntime,
  sendOf,
  stateOf,
  UnsupportedCloudOperationError,
} from "./cloud-session.ts";
import { type EngineHome, EngineHomeError, withEngineHome } from "./engine-home.ts";
import { isConnectionLost, isKiroSessionNotFound, KasEngine, kasSpawnSpec } from "./kas-engine.ts";
import {
  KIRO_KEY_UNAVAILABLE,
  type KiroKeys,
  KiroKeyUnavailableError,
  SecretsManagerKiroKeys,
} from "./kiro-keys.ts";
import { createLogger, type Logger } from "./logger.ts";
import { type MetricSink, Metrics, powertoolsMetricSink } from "./metrics.ts";
import { TurnSettler } from "./settle.ts";
import { traced } from "./tracer.ts";
import type { SpawnFn } from "./transport.ts";
import { type MessageVisibility, SqsMessageVisibility } from "./visibility.ts";

/**
 * Detach from a running turn when less than this much invocation time is left.
 * The `DETACH_MARGIN_MS` env var overrides it (e.g. `890000` on a 15-minute
 * function detaches ~10 s into a turn, to exercise the catch-up live).
 */
export const DETACH_MARGIN_MS = 90_000;

/**
 * How often a worker that follows a turn reads the session for the delete mark: about 400 reads of
 * one item for a turn of 13.5 minutes. The worker sees a mark within this time when its reads
 * succeed (DL-6 asks for 5 seconds).
 */
export const MARK_POLL_MS = 2_000;

/**
 * How often an automatic close looks again when the session changed under it (a turn that ended
 * between the refusal of the mark and the put-off). Each round follows a change that a turn made,
 * so a few suffice; then the command fails and comes back.
 */
const CLOSE_ROUNDS = 5;

/**
 * The timers the race of a turn uses: the detach timer and the read of the mark. A test replaces
 * them with its own clock. `after` runs `fn` once, in `ms`, and returns what cancels it.
 */
export interface TurnTimers {
  after(ms: number, fn: () => void): () => void;
}

const realTimers: TurnTimers = {
  after(ms, fn) {
    const handle = setTimeout(fn, ms);
    return () => clearTimeout(handle);
  },
};

/** Parse the `DETACH_MARGIN_MS` env override: a non-negative integer, else null. */
function detachMarginFromEnv(env: NodeJS.ProcessEnv, logger: Logger): number | null {
  const raw = env.DETACH_MARGIN_MS;
  if (raw === undefined || raw === "") {
    return null;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    logger.warn("detach_margin_invalid", { value: raw, defaultMs: DETACH_MARGIN_MS });
    return null;
  }
  return value;
}

/* ----------------------------- SQS event types ---------------------------- */
/**
 * Minimal structural copies of the AWS Lambda SQS event/response contract.
 * The bridge package intentionally has NO @types/aws-lambda dependency, so the
 * exact shape the native SQS event-source mapping delivers / expects is encoded
 * here: `Records[].messageId`/`body`/`messageAttributes` in,
 * `batchItemFailures[].itemIdentifier` (= messageId) out. This is the documented
 * ReportBatchItemFailures contract.
 */
export interface SQSRecord {
  messageId: string;
  receiptHandle?: string;
  body: string;
  attributes?: Record<string, string>;
  messageAttributes?: Record<string, unknown>;
}

export interface SQSEvent {
  Records: SQSRecord[];
}

export interface SQSBatchItemFailure {
  itemIdentifier: string;
}

export interface SQSBatchResponse {
  batchItemFailures: SQSBatchItemFailure[];
}

/** The part of the Lambda context the consumer reads. */
export interface LambdaContext {
  getRemainingTimeInMillis(): number;
}

/** An SQS handler: a batch in, the partial-failure report out. */
export type SQSHandler = (event: SQSEvent, context?: LambdaContext) => Promise<SQSBatchResponse>;

/**
 * A delete that Kiro did not confirm and that is tried again (design 5.5, ADR 25z69sk5): the command
 * fails, and the queue delivers it again after `waitMs`. Thrown by the delete, caught by
 * {@link LambdaConsumer}'s handling of a record, which sets that wait as the message's visibility
 * timeout before it reports the failure.
 */
export class DeleteNotConfirmedError extends Error {
  readonly waitMs: number;
  constructor(sessionId: string, waitMs: number) {
    super(
      `the delete of session ${sessionId} is not confirmed by Kiro; tried again in ${waitMs} ms`,
    );
    this.name = "DeleteNotConfirmedError";
    this.waitMs = waitMs;
  }
}

/**
 * The wait before the next attempt of a delete that Kiro did not confirm: as long as the delete has
 * waited already (the age of the mark), at least {@link DELETE_RETRY_MIN_WAIT_MS} and at most
 * {@link DELETE_RETRY_MAX_WAIT_MS}. The waits double, 30 seconds, 1, 2, 4 and 8 minutes, then every
 * 15 minutes, and no counter is stored (DL-27).
 */
export function deleteRetryWaitMs(markAgeMs: number): number {
  return Math.min(DELETE_RETRY_MAX_WAIT_MS, Math.max(DELETE_RETRY_MIN_WAIT_MS, markAgeMs));
}

/**
 * How long ago the session's delete was accepted, in milliseconds, or null when that is not known:
 * the session has no mark (its write failed) or the mark is not a time. A clock that is behind the
 * mark's gives 0 and not a negative age.
 */
function markAgeOf(item: SessionMetaItem | null, nowMs: number): number | null {
  const at =
    item?.deleteRequestedAt === undefined ? Number.NaN : Date.parse(item.deleteRequestedAt);
  return Number.isFinite(at) ? Math.max(0, nowMs - at) : null;
}

/** Per-invocation options. */
export interface HandleOptions {
  /** Remaining invocation time; without it a turn never detaches. */
  remainingTimeMs?: () => number;
}

/* -------------------------------- config ---------------------------------- */

/**
 * The consumer's configuration, read from the function env. There is no
 * COMMAND_QUEUE_URL here: the event-source mapping delivers the messages.
 */
export interface ConsumerConfig {
  tableName: string;
  bucketName: string;
  workspaceRoot: string;
  /**
   * The qualified (alias) ARN of the durable catch-up function. Unset on the
   * durable function itself, which never starts catch-ups.
   */
  catchUpFunctionArn?: string;
  /**
   * The FIFO command queue and the GitHub queue. Both set means the GitHub
   * feature is on: settles then drain the inbox and request PR harvests.
   */
  commandQueueUrl?: string;
  githubQueueUrl?: string;
  additionalDirectories?: string[];
  mcpServers?: unknown[];
  region?: string;
}

export interface ConsumerDeps {
  config: ConsumerConfig;
  /** Overrides for tests: injected AWS clients, spawner, scheduler, sinks, clock, env. */
  ddb?: DynamoDBDocumentClient;
  s3?: S3Client;
  secretsManager?: SecretsManagerClient;
  kiroKeys?: KiroKeys;
  sqs?: SQSClient;
  spawnFn?: SpawnFn;
  catchUpScheduler?: CatchUpScheduler;
  /** Wake plumbing; defaults are built from the queue URLs in the config. */
  commandQueue?: CommandQueue;
  githubQueue?: GithubQueue;
  /** Sets the visibility timeout of the command being handled (default: SQS, for the command queue). */
  visibility?: MessageVisibility;
  /** Detach margin (default: env `DETACH_MARGIN_MS`, else {@link DETACH_MARGIN_MS}). */
  detachMarginMs?: number;
  /** The timers of a turn's race (default: the real ones). */
  timers?: TurnTimers;
  logger?: Logger;
  metricSink?: MetricSink;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

function requireEnv(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) {
    throw new Error(`missing required env var: ${name}`);
  }
  return value;
}

/** Build a {@link ConsumerConfig} from the function env. */
export function consumerConfigFromEnv(env: NodeJS.ProcessEnv = process.env): ConsumerConfig {
  return {
    tableName: requireEnv(env, "TABLE_NAME"),
    bucketName: requireEnv(env, "BUCKET_NAME"),
    workspaceRoot: env.WORKSPACE_ROOT ?? "/workspace",
    ...(env.CATCH_UP_FUNCTION_ARN ? { catchUpFunctionArn: env.CATCH_UP_FUNCTION_ARN } : {}),
    ...(env.COMMAND_QUEUE_URL ? { commandQueueUrl: env.COMMAND_QUEUE_URL } : {}),
    ...(env.GITHUB_QUEUE_URL ? { githubQueueUrl: env.GITHUB_QUEUE_URL } : {}),
    ...(env.ADDITIONAL_DIRECTORIES
      ? { additionalDirectories: env.ADDITIONAL_DIRECTORIES.split(",").filter(Boolean) }
      : {}),
    ...(env.AWS_REGION ? { region: env.AWS_REGION } : {}),
  };
}

/** The trigger recorded on turns a person started. */
const USER_TRIGGER: TurnTrigger = { source: "user", deliveryIds: [] };

/** How a turn's `session/prompt` race ended. */
type TurnOutcome =
  | { kind: "done"; stopReason?: string }
  | { kind: "error"; error: unknown }
  | { kind: "detach"; reason?: "connection_lost" }
  /** The session carries the delete mark (`at`, as stored): stop following. */
  | { kind: "marked"; at: string };

/* ------------------------------ the consumer ------------------------------ */

/**
 * The engine-driven cloud consumer. Owns the per-session runtime map, the
 * cloud->local id map, and the shared {@link CloudSession} primitives, and
 * dispatches a single {@link Command}. Constructed ONCE per warm Lambda
 * container and invoked per SQS batch via {@link handleEvent}; durable
 * catch-up rounds call {@link catchUpOnce} directly.
 */
export class LambdaConsumer {
  private readonly repo: Repository;
  private readonly logger: Logger;
  private readonly metrics: Metrics;
  private readonly cloud: CloudSession;
  private readonly scheduler: CatchUpScheduler | undefined;
  private readonly settler: TurnSettler;
  private readonly commandQueue: CommandQueue | undefined;
  private readonly visibility: MessageVisibility | undefined;
  private readonly kiroKeys: KiroKeys;
  private readonly env: NodeJS.ProcessEnv;
  private readonly spawnFn?: SpawnFn;
  private readonly detachMarginMs: number;
  private readonly workspaceRoot: string;
  private readonly additionalDirectories?: string[];
  private readonly mcpServers: unknown[];
  private readonly now: () => number;
  private readonly timers: TurnTimers;

  private readonly runtimes = new Map<string, SessionRuntime>();
  /** Cloud (Kiro) id -> our session id. */
  private readonly kiroToLocal: Map<string, string>;

  private constructor(args: {
    repo: Repository;
    logger: Logger;
    metrics: Metrics;
    cloud: CloudSession;
    scheduler: CatchUpScheduler | undefined;
    settler: TurnSettler;
    commandQueue: CommandQueue | undefined;
    visibility: MessageVisibility | undefined;
    kiroKeys: KiroKeys;
    env: NodeJS.ProcessEnv;
    spawnFn?: SpawnFn;
    detachMarginMs: number;
    config: ConsumerConfig;
    kiroToLocal: Map<string, string>;
    now: () => number;
    timers: TurnTimers;
  }) {
    this.repo = args.repo;
    this.logger = args.logger;
    this.metrics = args.metrics;
    this.cloud = args.cloud;
    this.scheduler = args.scheduler;
    this.settler = args.settler;
    this.commandQueue = args.commandQueue;
    this.visibility = args.visibility;
    this.kiroKeys = args.kiroKeys;
    this.env = args.env;
    if (args.spawnFn) {
      this.spawnFn = args.spawnFn;
    }
    this.detachMarginMs = args.detachMarginMs;
    this.workspaceRoot = args.config.workspaceRoot;
    this.additionalDirectories = args.config.additionalDirectories;
    this.mcpServers = args.config.mcpServers ?? [];
    this.kiroToLocal = args.kiroToLocal;
    this.now = args.now;
    this.timers = args.timers;
  }

  /**
   * Build the consumer: the Repository (DynamoDB + S3), Metrics, Logger, the
   * CloudSession primitives, the catch-up scheduler, and the reader of the
   * logins' Kiro keys. No key is read here: each command reads its session's.
   */
  static async create(deps: ConsumerDeps): Promise<LambdaConsumer> {
    const env = deps.env ?? process.env;
    const now = deps.now ?? (() => Date.now());
    const logger = deps.logger ?? createLogger({ bindings: { component: "bridge-lambda" } });
    const metrics = new Metrics(deps.metricSink ?? powertoolsMetricSink());

    const region = deps.config.region ?? env.AWS_REGION ?? "us-east-1";
    const ddb = deps.ddb ?? DynamoDBDocumentClient.from(traced(new DynamoDBClient({ region })));
    const s3 = deps.s3 ?? traced(new S3Client({ region }));
    const kiroKeys =
      deps.kiroKeys ??
      new SecretsManagerKiroKeys({
        client: deps.secretsManager ?? traced(new SecretsManagerClient({ region })),
        logger,
      });

    const repo = new Repository({
      ddb,
      s3,
      tableName: deps.config.tableName,
      bucketName: deps.config.bucketName,
      now,
    });

    const sqs = deps.sqs ?? traced(new SQSClient({ region }));
    const scheduler =
      deps.catchUpScheduler ??
      (deps.config.catchUpFunctionArn
        ? new LambdaCatchUpScheduler({
            lambda: traced(new LambdaClient({ region })),
            functionArn: deps.config.catchUpFunctionArn,
            logger,
          })
        : undefined);

    // Wakes and harvests need BOTH queues; queued prompts need the command queue.
    const githubQueue =
      deps.githubQueue ??
      (deps.config.githubQueueUrl
        ? new SqsGithubQueue({ sqs, queueUrl: deps.config.githubQueueUrl })
        : undefined);
    const commandQueue =
      deps.commandQueue ??
      (deps.config.commandQueueUrl
        ? new SqsCommandQueue({ sqs, queueUrl: deps.config.commandQueueUrl })
        : undefined);

    const visibility =
      deps.visibility ??
      (deps.config.commandQueueUrl
        ? new SqsMessageVisibility({ sqs, queueUrl: deps.config.commandQueueUrl })
        : undefined);

    const kiroToLocal = new Map<string, string>();
    const cloud = new CloudSession({ repo, logger, metrics, now });
    const settler = new TurnSettler({
      repo,
      logger,
      metrics,
      now,
      // The command queue alone is enough to run queued prompts; wakes and harvests also need the
      // GitHub queue (the GitHub feature).
      ...(commandQueue ? { queue: commandQueue } : {}),
      ...(commandQueue && githubQueue ? { githubQueue } : {}),
    });

    return new LambdaConsumer({
      repo,
      logger,
      metrics,
      cloud,
      scheduler,
      settler,
      commandQueue,
      visibility,
      kiroKeys,
      env,
      ...(deps.spawnFn ? { spawnFn: deps.spawnFn } : {}),
      detachMarginMs: deps.detachMarginMs ?? detachMarginFromEnv(env, logger) ?? DETACH_MARGIN_MS,
      config: deps.config,
      kiroToLocal,
      now,
      timers: deps.timers ?? realTimers,
    });
  }

  private inputsFor(inputs?: Partial<SessionInputs>): SessionInputs {
    return {
      cwd: this.workspaceRoot,
      ...(this.additionalDirectories ? { additionalDirectories: this.additionalDirectories } : {}),
      mcpServers: this.mcpServers,
      ...(inputs ?? {}),
    };
  }

  /**
   * Get (or create) the runtime and sync it with the durable META row, which
   * another container or a catch-up may have changed since this container
   * last saw the session.
   */
  private async refresh(id: string): Promise<{ rt: SessionRuntime; item: SessionMetaItem | null }> {
    let rt = this.runtimes.get(id);
    if (!rt) {
      rt = createRuntime(id, this.inputsFor(), this.now);
      this.runtimes.set(id, rt);
    }
    const item = await this.repo.getSession(id);
    if (item) {
      rt.machine = stateOf(item);
      rt.kiroSessionId = item.kiroSessionId;
      rt.activeTurnId = item.activeTurnId;
      rt.launched ||= item.status !== "provisioning";
      if (item.kiroSessionId) {
        this.kiroToLocal.set(item.kiroSessionId, id);
      }
    }
    return { rt, item };
  }

  /**
   * The Kiro key of the login a session belongs to. The login comes from the session's record: the
   * `sub` a command carries is not used. Throws {@link KiroKeyUnavailableError}. Callers read the
   * key before they change anything about the session.
   */
  private keyOf(item: SessionMetaItem | null): Promise<string> {
    return this.kiroKeys.forLogin(item?.createdBy);
  }

  /**
   * Start an engine with `apiKey` in a new, empty directory, run `fn` against it, and always stop
   * it and delete the directory. When the directory cannot be made, `notStarted` gets the error in
   * place of `fn`: a command that has changed the session by then has to settle it, since a retry
   * would take it for one that is running.
   */
  private async withEngine<T>(
    apiKey: string,
    fn: (engine: KasEngine, home: EngineHome) => Promise<T>,
    notStarted?: (err: EngineHomeError) => Promise<T>,
  ): Promise<T> {
    const run = withEngineHome(this.workspaceRoot, this.logger, async (home) => {
      const engine = new KasEngine({
        spec: kasSpawnSpec({ env: this.env, apiKey, home }),
        ...(this.spawnFn ? { spawnFn: this.spawnFn } : {}),
        logger: this.logger,
      });
      engine.start();
      try {
        return await fn(engine, home);
      } finally {
        await engine.stop();
      }
    });
    return notStarted
      ? run.catch((err: unknown) => {
          if (err instanceof EngineHomeError) {
            return notStarted(err);
          }
          throw err;
        })
      : run;
  }

  /**
   * Process one SQS batch. Records are handled SEQUENTIALLY so per-group (=
   * per-session) ordering is honored. Returns the partial-batch failure report:
   * only genuinely TRANSIENT failures appear in batchItemFailures.
   */
  async handleEvent(event: SQSEvent, opts: HandleOptions = {}): Promise<SQSBatchResponse> {
    const batchItemFailures: SQSBatchItemFailure[] = [];
    try {
      for (const record of event.Records) {
        const transient = await this.handleRecord(record, opts);
        if (transient) {
          batchItemFailures.push({ itemIdentifier: record.messageId });
        }
      }
    } finally {
      this.metrics.flush();
    }
    return { batchItemFailures };
  }

  /**
   * Handle a single SQS record. Returns true when the record must be RETRIED
   * (a transient failure), false when it is done (success, idempotent no-op,
   * or a PERMANENT rejection persisted as a client-visible event).
   */
  private async handleRecord(record: SQSRecord, opts: HandleOptions): Promise<boolean> {
    let body: unknown;
    try {
      body = JSON.parse(record.body);
    } catch (err) {
      // An unparseable body can never succeed on retry; ack it (do not retry).
      this.logger.error("consumer_parse_error", {
        messageId: record.messageId,
        error: String(err),
      });
      return false;
    }
    const command = body as Command;
    // A cancel and a steer leave no row of their own to tell a repeat by (a rejected cancel is an
    // event, a steer starts a turn without an id from the caller). The API sends the same command
    // again when a call died and its retry came, and the command queue drops the repeat only for
    // five minutes; after that the record of the handled id is what stops a second rejection or a
    // second turn. Set config and answer permission do nothing on a cloud session.
    const onceOnly = command.kind === "cancel" || command.kind === "steer";
    try {
      if (onceOnly && (await this.repo.commandHandled(command.commandId))) {
        this.logger.info("command_already_handled", {
          kind: command.kind,
          sessionId: command.sessionId,
          commandId: command.commandId,
        });
        return false;
      }
      await this.dispatch(command, opts);
      if (onceOnly) {
        await this.markHandled(command);
      }
      return false;
    } catch (err) {
      if (err instanceof UnsupportedCloudOperationError) {
        // PERMANENT rejection (mid-turn steer/cancel, or `adopt`). Keep it LOUD -- a warn log AND a client-visible
        // rejection event -- but ack the record so SQS deletes it and the FIFO
        // group keeps moving.
        this.logger.warn("command_unsupported_cloud", {
          kind: command.kind,
          sessionId: command.sessionId,
          operation: err.operation,
          error: err.message,
        });
        try {
          await this.recordUnsupportedRejection(command, err.operation, err.message);
        } catch (persistErr) {
          this.logger.warn("command_rejection_persist_error", {
            sessionId: command.sessionId,
            error: String(persistErr),
          });
        }
        if (onceOnly) {
          await this.markHandled(command);
        }
        return false;
      }
      if (err instanceof DeleteNotConfirmedError) {
        // Expected while Kiro does not answer: not an error line. The wait is set before the failure
        // is reported, so the command comes back then and not after the queue's 15 minutes.
        await this.setRetryWait(record, command.sessionId, err.waitMs);
        return true;
      }
      this.logger.error("command_dispatch_error", {
        kind: command.kind,
        sessionId: command.sessionId,
        error: String(err),
      });
      return true;
    }
  }

  /**
   * Record that a command was handled. A record that cannot be written leaves the command as it was
   * before the record existed (a repeat after the queue's window is handled again), and must not
   * turn a command that ran into one the queue delivers again at once.
   */
  private async markHandled(command: Command): Promise<void> {
    try {
      await this.repo.markCommandHandled(command.commandId, command.sessionId);
    } catch (err) {
      this.logger.warn("command_handled_record_error", {
        kind: command.kind,
        commandId: command.commandId,
        error: String(err),
      });
    }
  }

  /**
   * Make the queue deliver this record's command again after `waitMs` and not after the queue's 15
   * minutes: the message's visibility timeout is set to the wait, in whole seconds, before the
   * record is reported as failed. A call that fails, or a record without a receipt handle, leaves
   * the 15 minutes: the delete is tried again later and not sooner, and the metric
   * `DeleteRetryWaitNotSet` counts it.
   */
  private async setRetryWait(record: SQSRecord, sessionId: string, waitMs: number): Promise<void> {
    const seconds = Math.ceil(waitMs / 1000);
    let why: string | null = null;
    if (!this.visibility) {
      why = "no_queue";
    } else if (!record.receiptHandle) {
      why = "no_receipt_handle";
    } else {
      try {
        await this.visibility.set(record.receiptHandle, seconds);
      } catch (err) {
        why = "call_failed";
        this.logger.warn("delete_retry_wait_failed", {
          sessionId,
          waitSeconds: seconds,
          error: String(err),
        });
      }
    }
    if (why !== null) {
      this.metrics.count("DeleteRetryWaitNotSet", 1, { why });
      this.logger.warn("delete_retry_wait_not_set", { sessionId, waitSeconds: seconds, why });
      return;
    }
    this.logger.info("delete_retry_scheduled", { sessionId, waitSeconds: seconds });
  }

  /** Dispatch a command by kind. */
  async dispatch(command: Command, opts: HandleOptions = {}): Promise<void> {
    const log = this.logger.child({
      sub: command.sub,
      sessionId: command.sessionId,
      commandId: command.commandId,
      kind: command.kind,
    });
    log.info("command_received");
    switch (command.kind) {
      case "launch":
        await this.launch(
          command.sessionId,
          {
            ...(command.turnId ? { turnId: command.turnId } : {}),
            prompt: command.prompt,
            repos: command.repos,
            ...(command.mode ? { mode: command.mode } : {}),
            ...(command.model ? { model: command.model } : {}),
            ...(command.effort ? { effort: command.effort } : {}),
          },
          opts,
        );
        return;
      case "prompt":
        await this.steer(
          command.sessionId,
          command.prompt,
          command.whenBusy,
          command.turnId,
          opts,
          command.trigger,
          command.queued === true,
        );
        return;
      case "steer":
        await this.steer(command.sessionId, command.content, "steer", undefined, opts);
        return;
      case "cancel":
        await this.cancel(command.sessionId);
        return;
      case "answerPermission":
        // Cloud turns never ask for a permission, so there is no held-open
        // request to resolve: a stray answerPermission is a logged no-op.
        log.info("answer_permission_noop_cloud", { requestId: command.requestId });
        return;
      case "setConfig":
        // The per-turn model/effort/mode travel with the launch command; a
        // standalone setConfig is a logged no-op.
        log.info("set_config_noop_cloud");
        return;
      case "delete": {
        if (command.source === "webhook") {
          // An automatic close: carried out only for the turn it was decided after (design 5.4).
          await this.carryOutClose(command);
          return;
        }
        await this.markForDelete(command.sessionId);
        await this.failQueuedPromptsForDelete(command.sessionId, command.source);
        await this.markDeleted(command.sessionId, command.source ?? "rest");
        return;
      }
      case "reconcileAll":
        await this.reconcileAll();
        return;
      case "reconcile":
        await this.reconcile(command.sessionId);
        return;
      case "adopt":
        // adopt is not supported; reject it LOUDLY so it is logged + persisted
        // as a client-visible rejection + deleted.
        await this.refresh(command.sessionId);
        throw new UnsupportedCloudOperationError(
          "adopt",
          "adopt/session-load is not supported by the bridge",
        );
      default: {
        const never: never = command;
        throw new Error(`unknown command kind: ${(never as { kind: string }).kind}`);
      }
    }
  }

  /* --------------------------------- launch -------------------------------- */

  /**
   * Launch a cloud session (session/new) and run its first turn. A redelivered
   * launch is a logged no-op; if the earlier delivery left a running turn
   * behind (a hard kill before it could detach), a catch-up is scheduled.
   */
  private async launch(id: string, args: CloudLaunchArgs, opts: HandleOptions): Promise<void> {
    const { rt, item } = await this.refresh(id);
    rt.inputs = this.inputsFor({
      ...(args.mode ? { modeId: args.mode } : {}),
      ...(args.model ? { modelId: args.model } : {}),
      ...(args.effort ? { effortLevel: args.effort } : {}),
      ...(args.repos.length > 0 ? { repos: args.repos } : {}),
    });

    if (await this.cloud.launchAlreadyIssued(id, rt)) {
      this.logger.info("launch_idempotent_skip", { sessionId: id });
      if (args.turnId !== undefined && item !== null && item.activeTurnId !== args.turnId) {
        // The session does not hold the launch's turn: an earlier delivery ended it, and that end
        // may have stopped after it gave the session back (`idle`, or `failed`), before the settle
        // that starts or fails the next queued prompt. As in `steer`, the row says what is left.
        const row = await this.repo.getTurnSend(id, args.turnId);
        if (row !== null) {
          this.logger.info("turn_already_recorded", {
            sessionId: id,
            turnId: args.turnId,
            status: row.status,
            stopReason: row.stopReason,
          });
          await this.finishRecordedTurn(rt, {
            turnId: args.turnId,
            row,
            launch: true,
            afterSeq: item.eventSeq,
            prompt: args.prompt,
          });
          return;
        }
        if (item.status === "failed") {
          // A launch that failed before its turn had a row (`failLaunch`), and may have stopped
          // after it wrote `failed`: its settle fails the prompts that wait on the queue.
          await this.settle(rt, { sessionId: id, turnId: null, outcome: "session_failed" });
          return;
        }
      }
      await this.catchUpLeftover(rt, item, {
        launch: true,
        prompt: args.prompt,
        ...(args.turnId ? { turnId: args.turnId } : {}),
      });
      return;
    }
    let apiKey: string;
    try {
      apiKey = await this.keyOf(item);
    } catch (err) {
      await this.failLaunch(rt, err);
      return;
    }
    rt.launched = true;
    rt.launchStartedAt = this.now();
    rt.turnStartedAt = this.now();
    // The API minted the first turn's id and keeps the prompt on the queue under it; a command
    // from before that has none, and the turn gets one here.
    const turnId = args.turnId ?? ulid();
    const afterSeq = item?.eventSeq ?? 0;
    this.logger.info("launch_path_decision", {
      sessionId: id,
      path: "engine",
      repoCount: args.repos.length,
    });

    await this.withEngine(
      apiKey,
      async (engine, home) => {
        let kiroSessionId: string;
        try {
          await engine.initialize();
          // The first of the three reads (DL-7): a session that was marked before it gets no Kiro
          // session. The engine is up by now so that nothing but this read stands before the call.
          if (await this.markedBefore(rt, turnId, "session_new")) {
            await this.stopForDeleting(rt, turnId, undefined, "session_new");
            return;
          }
          kiroSessionId = await engine.newCloudSession({
            cwd: home.workspace,
            repos: args.repos,
          });
        } catch (err) {
          await this.failLaunch(rt, err);
          return;
        }

        // A worker killed here leaves a Kiro session that no row names: issue:k55r702j
        rt.kiroSessionId = kiroSessionId;
        this.kiroToLocal.set(kiroSessionId, id);
        this.cloud.applyMachine(rt, { kind: "provisioned" });
        this.cloud.applyMachine(rt, { kind: "prompt.sent" });
        rt.activeTurnId = turnId;
        {
          let written: SessionWrite;
          try {
            // The settings the launch did not set are kept from the item that the write reads (and
            // whose version it checks): no read of its own stands outside this try. A session that
            // is not there (`missing`) goes on, as before the mark.
            written = (
              await this.repo.patchSession(id, (current) => ({
                status: rt.machine.session,
                activeTurnId: turnId,
                kiroSessionId,
                model: args.model ?? current.model,
                mode: args.mode ?? current.mode,
                effort: args.effort ?? current.effort,
              }))
            ).result;
          } catch (err) {
            // The write that gives the session its first turn failed, and the worker is alive. The
            // session is `provisioning` still (the write is not known to have landed, and when it
            // did, the failure below overwrites it), and a redelivery in this container would take
            // the launch for one that ran (`rt.launched`) and leave it so for ever. The launch
            // fails, as one that could not start. The Kiro session that `session/new` made is named
            // nowhere and is left (issue:k55r702j); its id is logged for whoever looks for it.
            this.logger.error("launch_first_write_failed", {
              sessionId: id,
              turnId,
              kiroSessionId,
              error: String(err),
            });
            rt.machine = { session: "provisioning", turn: null };
            rt.kiroSessionId = null;
            rt.activeTurnId = null;
            await this.failLaunch(rt, err);
            return;
          }
          const result = written;
          if (result === "deleted") {
            // Deleted while the sandbox started: the delete found no Kiro session to remove, so
            // this one is removed here (best effort), and no turn starts.
            await this.deleteOrphanRemote(engine, id, kiroSessionId);
            await this.finishedAfterDelete(rt, turnId, { started: false });
            return;
          }
          if (result === "deleting") {
            // A delete was accepted while the sandbox started, and the write that starts the turn
            // was refused with the Kiro id in it. The id is written alone, no turn starts, and the
            // delete command behind this one deletes that Kiro session (DL-11).
            await this.keepKiroSessionForDelete(rt, engine, turnId, kiroSessionId);
            return;
          }
        }
        this.metrics.count("SessionsLaunched");
        this.metrics.count("LaunchPath", 1, { path: "engine" });
        this.logger.info("session_launched", { sessionId: id, path: "engine", kiroSessionId });

        // The launch turn is the session's first turn. A write that fails from here until the prompt
        // is sent leaves a turn that Kiro never got: it ends as failed, and so does the session.
        const unsent = { turnId, launch: true, afterSeq, sure: true, prompt: args.prompt } as const;
        try {
          const recorded = await this.cloud.recordTurnStart(rt, turnId, args.prompt, USER_TRIGGER);
          if (recorded === "deleted") {
            // The delete landed after the Kiro id was written; it may have read the row before.
            await this.deleteOrphanRemote(engine, id, kiroSessionId);
            await this.finishedAfterDelete(rt, turnId, { started: false });
            return;
          }
          if (recorded !== "written") {
            // Another delivery wrote this turn's row: it is not started a second time.
            await this.finishRecordedTurn(rt, { ...unsent, row: recorded.exists });
            return;
          }
          if (args.turnId && !(await this.queuedPromptStarted(rt, turnId))) {
            // A marked or deleted session: the delete ends the turn (see queuedPromptStarted).
            return;
          }
        } catch (err) {
          // Not marked: Kiro has not got the prompt, so the turn ends as never sent.
          await this.endUnsentTurn(rt, { ...unsent, cause: err });
          return;
        }
        await this.runTurn(
          rt,
          engine,
          turnId,
          args.prompt,
          { afterSeq, turnOrdinal: 1, launch: true },
          opts,
        );
      },
      (err) => this.failLaunch(rt, err),
    );
  }

  /**
   * LOUD FAILURE: no cloud session. Drive the session to `failed`. A login without a key is
   * something its owner can put right, so the event log says so first.
   */
  private async failLaunch(rt: SessionRuntime, err: unknown): Promise<void> {
    // Until `failed` is written this runtime has not launched: any read or write below that throws
    // brings the command back, and the redelivery to this warm container must launch (or fail)
    // again, not take the launch for one that ran and leave the session `provisioning` for ever.
    rt.launched = false;
    rt.machine = { session: "provisioning", turn: null };
    if (await this.isDeleted(rt.id)) {
      // Deleted while it launched: it stays deleted, and nobody is told the launch failed.
      await this.finishedAfterDelete(rt, null, { started: false });
      return;
    }
    if (err instanceof KiroKeyUnavailableError) {
      await this.cloud.writeEvent(
        rt,
        {
          type: "session.info",
          sessionId: rt.id,
          turnId: null,
          replay: false,
          rawType: KIRO_KEY_UNAVAILABLE,
          kind: KIRO_KEY_UNAVAILABLE,
          payload: { error: err.message },
        },
        this.now(),
      );
    }
    this.cloud.applyMachine(rt, { kind: "provision_failed" });
    rt.activeTurnId = null;
    rt.turnStartedAt = null;
    // A write that throws here leaves `rt.launched` false (above): the redelivery launches again,
    // as a container that has not seen the session would (a Kiro session that this one made, if
    // any, is the leak of issue:k55r702j).
    const { result } = await this.repo.patchSession(rt.id, {
      status: rt.machine.session,
      activeTurnId: null,
    });
    rt.launched = true;
    if (result === "deleted") {
      await this.finishedAfterDelete(rt, null, { started: false });
      return;
    }
    this.metrics.count("CloudLaunchFailed");
    this.logger.error("cloud_launch_failed", { sessionId: rt.id, error: String(err) });
    // The session is failed: any pending wake items are dropped.
    await this.settler.settled({ sessionId: rt.id, turnId: null, outcome: "session_failed" });
  }

  /* --------------------------- prompt / steer / cancel --------------------- */

  /**
   * Resolve a follow-up `prompt`/`steer`. A redelivery of the turn that META
   * says is active is a no-op (plus a catch-up, in case it was left behind);
   * otherwise the shared rules apply: an idle session takes a fresh prompt, a
   * `whenBusy=reject` is a quiet skip, and a mid-turn steer throws
   * {@link UnsupportedCloudOperationError}. A `whenBusy=queue` prompt goes on
   * the session's queue instead, and a `queued` command (a drain's) starts the
   * prompt it claimed.
   */
  private async steer(
    id: string,
    content: string,
    whenBusy: "steer" | "queue" | "reject",
    turnId: string | undefined,
    opts: HandleOptions,
    trigger?: TurnTrigger,
    queued = false,
  ): Promise<void> {
    const { rt, item } = await this.refresh(id);
    if (turnId !== undefined && item?.activeTurnId === turnId) {
      this.logger.info("prompt_idempotent_skip", { sessionId: id, turnId });
      await this.catchUpLeftover(rt, item, { prompt: content, ...(trigger ? { trigger } : {}) });
      return;
    }
    if (turnId !== undefined) {
      // The session does not hold this turn. A turn that has a row was started by an earlier
      // delivery of this command (ADR 8kq404jn), whose end may have stopped after it gave the
      // session back: the settle, which ends the row and starts the next queued prompt, may not
      // have run. Read before the queue's entry and `issuedTurns`, which only say that the turn was
      // taken: the row is never started again, and what its end left undone is finished.
      const row = await this.repo.getTurnSend(id, turnId);
      if (row !== null) {
        this.logger.info("turn_already_recorded", {
          sessionId: id,
          turnId,
          status: row.status,
          stopReason: row.stopReason,
        });
        await this.finishRecordedTurn(rt, {
          turnId,
          row,
          launch: false,
          afterSeq: item?.eventSeq ?? 0,
          prompt: content,
          ...(trigger ? { trigger } : {}),
        });
        return;
      }
    }
    if (turnId !== undefined && queued) {
      await this.startQueuedPrompt(rt, item, content, turnId, opts);
      return;
    }
    if (turnId !== undefined && whenBusy === "queue") {
      await this.queuePrompt(id, content, turnId);
      return;
    }
    // A wake turn only ever starts an idle session. If a manual prompt (or
    // anything else) got there first, put the items back: the settle of the
    // turn that is running drains them again.
    if (trigger && turnId !== undefined && item?.status !== "idle") {
      this.logger.info("wake_turn_not_started", { sessionId: id, turnId, status: item?.status });
      await this.releaseWake(id, turnId, trigger);
      return;
    }
    if (whenBusy === "queue") {
      // A queue command without a turn id predates the queue: nothing to keep it under.
      throw new UnsupportedCloudOperationError(
        "queue",
        "a queued prompt needs a turn id; send the prompt again",
      );
    }
    // Prompts waiting in the queue make the session busy: they run first, so a person's
    // steer or reject must not start a turn ahead of them. (A wake is held back by the drain.)
    const queueOpen = trigger
      ? false
      : (await openQueuedPrompts({ repo: this.repo }, id)).length > 0;
    if (
      whenBusy === "steer" &&
      turnId !== undefined &&
      !trigger &&
      (rt.machine.turn === "running" || queueOpen)
    ) {
      // The API refuses a steer for a busy session, so this one looked idle there and is busy now
      // (a turn or a queued prompt got in first). Rejecting would lose a prompt its caller was told
      // was accepted: keep it on the queue, behind what is in front of it.
      if (rt.issuedTurns.has(turnId) || (await this.repo.getTurn(id, turnId)) !== null) {
        // A redelivery of a steer that already ran as a turn.
        this.logger.info("prompt_idempotent_skip", { sessionId: id, turnId });
        return;
      }
      this.logger.info("steer_queued_race", { sessionId: id, turnId });
      await this.queuePrompt(id, content, turnId, "steer");
      return;
    }
    const decision = this.cloud.classifySteer(rt, id, whenBusy, turnId, queueOpen);
    if (decision === "prompt") {
      await this.prompt(rt, item, content, turnId, opts, trigger);
    } else if (decision === "reject" && trigger && turnId !== undefined) {
      await this.releaseWake(id, turnId, trigger);
    }
    // "idempotent" and "reject" are logged no-ops inside classifySteer.
  }

  /**
   * Keep a `whenBusy=queue` prompt on the session's queue and start whatever is due. The API
   * stored the prompt already; a command from before the queue existed stores it here. A session
   * that is gone fails it (the drain says why). Throws when the next prompt cannot be sent, so
   * the command is retried (storing the prompt again is a no-op).
   */
  private async queuePrompt(
    id: string,
    prompt: string,
    turnId: string,
    sentAs: "queue" | "steer" = "queue",
  ): Promise<void> {
    await this.repo.putQueuedPrompt({ sessionId: id, id: turnId, prompt, sentAs });
    this.logger.info("queued_prompt_received", { sessionId: id, turnId });
    if (!this.settler.canDrainQueue) {
      // Nothing here can start it later, so say so now instead of leaving it queued for ever.
      this.logger.error("queue_unavailable", { sessionId: id, turnId });
      await failQueuedPrompt(this.queueDeps, id, turnId, { reason: "not_sent", source: "bridge" });
      return;
    }
    await this.settler.drainQueueOrThrow(id);
  }

  /**
   * A drain (or the API, for a `steer` or `reject` to an idle session) claimed a queued prompt and
   * sent it as a command. Start it when it is still `delivered` (a redelivery finds it started, or
   * failed) and the session is idle. When the session is busy, give it back to the queue (the
   * settle of the running turn drains again), or fail it with `session_busy` when it was sent with
   * `reject`. Fail it when the session is gone.
   */
  private async startQueuedPrompt(
    rt: SessionRuntime,
    item: SessionMetaItem | null,
    content: string,
    turnId: string,
    opts: HandleOptions,
  ): Promise<void> {
    const id = rt.id;
    const queued = await this.repo.getQueuedPrompt(id, turnId);
    if (queued?.status !== "delivered") {
      this.logger.info("queued_prompt_skip", { sessionId: id, turnId, status: queued?.status });
      return;
    }
    if (!item || item.status === "deleted" || item.status === "failed") {
      await failQueuedPrompt(this.queueDeps, id, turnId, {
        reason: item?.status === "failed" ? "session_failed" : "session_deleted",
        source: "bridge",
      });
      return;
    }
    if (item.status !== "idle") {
      this.logger.info("queued_prompt_not_started", { sessionId: id, turnId, status: item.status });
      if (queued.sentAs === "reject") {
        await failQueuedPrompt(this.queueDeps, id, turnId, {
          reason: "session_busy",
          source: "bridge",
        });
        return;
      }
      await this.repo.releaseQueuedPrompt(id, turnId);
      return;
    }
    await this.prompt(rt, item, content, turnId, opts, undefined, true);
  }

  /**
   * The turn of a queued prompt is stored: say on the queue that the prompt has started, and
   * whether the turn may go on (issue 9gb0zaa7). The API fails the open prompts of a session right
   * after it writes the delete mark, and a drain that finds the mark fails them too, `delivered`
   * ones included, so the prompt of a turn that is being stored can fail between the write of the
   * turn and this call. `startQueuedPrompt` then answers false, or throws when its write meets the
   * transaction that fails the prompt (`TransactionConflictException`, which the SDK does not try
   * again).
   *
   * Nothing is ended here: in a marked or deleted session what ends the turn is the delete, which
   * decides once, from the rows, who owns the end ({@link endTurnOfDeleted}). So when the answer is
   * false or an error, the session is read first, and a read that fails counts as "no mark"
   * (DL-26); the prompt's entry is read only in a session that is not marked, below:
   *
   *  - deleted: the late finish, as for a turn that finds its session deleted
   *    ({@link finishedAfterDelete}).
   *  - marked: the turn does not run, and the row stays `running` for the delete command behind
   *    this one ({@link stopForDeleting}, step `prompt_start`).
   *  - otherwise the error is thrown. The callers hold it in the try that ends a turn whose prompt
   *    Kiro never got ({@link endUnsentTurn}), so the turn ends once as failed with `not_sent` and
   *    the session is given back (ADR 8kq404jn).
   *  - a false answer in a session that is not marked: the entry is read. One that has started is
   *    this worker's own write, whose answer was lost, and the turn goes on. One that has failed
   *    (the API failed it as `not_sent` after a send that it took for lost, issue w2d84w8s) must not
   *    run: an error is thrown, as above, and the prompt's own `turn.failed` is the turn's one end.
   */
  private async queuedPromptStarted(rt: SessionRuntime, turnId: string): Promise<boolean> {
    let error: unknown;
    try {
      if (await this.repo.startQueuedPrompt(rt.id, turnId)) {
        return true;
      }
    } catch (err) {
      error = err;
    }
    let item: SessionMetaItem | null = null;
    try {
      item = await this.repo.getSession(rt.id);
    } catch (err) {
      this.logger.warn("mark_read_failed", {
        sessionId: rt.id,
        turnId,
        step: "prompt_start",
        error: String(err),
      });
    }
    if (item?.status === "deleted") {
      await this.finishedAfterDelete(rt, turnId);
      return false;
    }
    if (item?.deleteRequestedAt !== undefined) {
      await this.stopForDeleting(rt, turnId, undefined, "prompt_start");
      return false;
    }
    if (error !== undefined) {
      throw error;
    }
    const entry = await this.repo.getQueuedPrompt(rt.id, turnId);
    if (entry?.status === "failed") {
      throw new Error(`the queued prompt failed before its turn started: ${entry.failReason}`);
    }
    return true;
  }

  /** Return a wake turn's inbox items to pending, or drop them when the session can no longer run. */
  private async releaseWake(id: string, turnId: string, trigger: TurnTrigger): Promise<void> {
    const ids = trigger.inboxIds ?? [];
    if (ids.length === 0) {
      return;
    }
    await this.repo.releaseInbox(id, ids, turnId);
    await this.settler.drainSoon(id);
  }

  /** Run a follow-up turn: load the remote session, then prompt it. */
  private async prompt(
    rt: SessionRuntime,
    item: SessionMetaItem | null,
    prompt: string,
    turnId: string | undefined,
    opts: HandleOptions,
    trigger?: TurnTrigger,
    queuedPrompt = false,
  ): Promise<void> {
    const id = rt.id;
    const afterSeq = item?.eventSeq ?? 0;
    // Read before anything changes. Without a key the turn still starts, and fails at once: that is
    // how whoever sent the prompt gets to know.
    let apiKey: string | null = null;
    let keyError: unknown;
    try {
      apiKey = await this.keyOf(item);
    } catch (err) {
      keyError = err;
    }
    const tid = turnId ?? ulid();
    if (turnId !== undefined) {
      // `steer` has read the turn's row: there is none.
      if (trigger?.inboxIds && trigger.inboxIds.length > 0) {
        // A wake starts only while its items are still claimed for it. Items that went back to
        // pending (its turn ended unsent, and the row of that end could not be written) or that a
        // drain claimed for another turn since are not its own any more: running it would send the
        // same wake twice.
        const ids = new Set(trigger.inboxIds);
        const held = (await this.repo.queryInbox(id)).some(
          (i) => ids.has(i.id) && i.status === "delivered" && i.deliveredTurnId === turnId,
        );
        if (!held) {
          this.logger.info("wake_items_not_held", { sessionId: id, turnId });
          return;
        }
      }
    }
    const begun = await this.cloud.beginResume(rt, id, turnId, tid);
    if (begun === "duplicate") {
      return;
    }
    if (begun === "deleting") {
      // A delete was accepted: the repository refused the write that starts the turn. The turn does
      // not start; the delete command behind this one ends the session.
      await this.stopForDeleting(rt, tid, trigger, "turn_write");
      return;
    }
    // A write that fails from here until the prompt is sent leaves a turn that Kiro never got, and
    // the worker knows it: the turn ends as failed now (the redelivery would end it as well).
    const unsent = {
      turnId: tid,
      launch: false,
      afterSeq,
      sure: true,
      prompt,
      ...(trigger ? { trigger } : {}),
    } as const;
    let recorded: Awaited<ReturnType<CloudSession["recordTurnStart"]>> = "deleted";
    if (begun !== "deleted") {
      try {
        recorded = await this.cloud.recordTurnStart(rt, tid, prompt, trigger ?? USER_TRIGGER);
      } catch (err) {
        await this.endUnsentTurn(rt, { ...unsent, cause: err });
        return;
      }
    }
    if (typeof recorded === "object") {
      // Another delivery wrote the row between the read above and the put: not started twice.
      await this.finishRecordedTurn(rt, { ...unsent, row: recorded.exists });
      return;
    }
    if (recorded === "deleted") {
      // Deleted since the command was read: the turn does not start, and a prompt that was
      // claimed for it fails as the delete would have failed it.
      if (queuedPrompt) {
        await failQueuedPrompt(this.queueDeps, id, tid, {
          reason: "session_deleted",
          source: "bridge",
        });
      }
      if (trigger) {
        // A wake's inbox items go back to pending, and the drain drops them for a deleted session.
        await this.releaseWake(id, tid, trigger);
      }
      await this.finishedAfterDelete(rt, tid, { started: false });
      return;
    }
    if (queuedPrompt) {
      try {
        if (!(await this.queuedPromptStarted(rt, tid))) {
          // A marked or deleted session: the delete ends the turn (see queuedPromptStarted).
          return;
        }
      } catch (err) {
        // Not marked: Kiro has not got the prompt, so the turn ends as never sent.
        await this.endUnsentTurn(rt, { ...unsent, cause: err });
        return;
      }
    }
    const cloudId = rt.kiroSessionId;
    if (!cloudId) {
      await this.failTurn(rt, new Error("no cloud session id to resume"), "turn_failed", afterSeq);
      return;
    }
    if (apiKey === null) {
      await this.failTurn(rt, keyError, KIRO_KEY_UNAVAILABLE, afterSeq);
      return;
    }
    await this.withEngine(
      apiKey,
      async (engine, home) => {
        // The load replay is history the log already holds: not recorded. Its
        // turn count places the new turn for a later catch-up.
        const replay: unknown[] = [];
        const unsubscribe = engine.onUpdate((sessionId, update) => {
          if (sessionId === cloudId) {
            replay.push(update);
          }
        });
        try {
          await engine.initialize();
          // The second of the three reads (DL-7). The turn is stored by now: a mark found here
          // leaves it `running` with its `activeTurnId`, for the delete command to end.
          if (await this.markedBefore(rt, tid, "session_load")) {
            await this.stopForDeleting(rt, tid, trigger, "session_load");
            return;
          }
          await engine.loadRemote(cloudId, home.workspace);
        } catch (err) {
          await this.failTurn(rt, err, "turn_failed", afterSeq);
          return;
        } finally {
          unsubscribe();
        }
        const turnOrdinal = countTurnStarts(replay) + 1;
        await this.runTurn(rt, engine, tid, prompt, { afterSeq, turnOrdinal }, opts, trigger);
      },
      (err) => this.failTurn(rt, err, "turn_failed", afterSeq),
    );
  }

  /** Classify a cancel (throws UnsupportedCloudOperationError on a running turn). */
  private async cancel(id: string): Promise<void> {
    const { rt } = await this.refresh(id);
    this.cloud.classifyCancel(rt, id);
  }

  /* ---------------------------------- turn --------------------------------- */

  /**
   * Prompt the engine and persist the turn's live updates until the prompt
   * resolves (settle the turn), fails (loud turn failure), or the invocation
   * nears its deadline (detach + schedule a catch-up; META stays `running`).
   * The caller stops the engine afterwards.
   */
  private async runTurn(
    rt: SessionRuntime,
    engine: KasEngine,
    turnId: string,
    text: string,
    place: { afterSeq: number; turnOrdinal: number; launch?: true },
    opts: HandleOptions,
    trigger?: TurnTrigger,
  ): Promise<void> {
    const cloudId = rt.kiroSessionId;
    if (!cloudId) {
      throw new Error("runTurn needs a cloud session id");
    }

    // Record on the turn's row that the prompt is about to be sent, with the turn's place in Kiro's
    // history. It is the last write before the prompt and stands BEFORE the read of the mark below,
    // so nothing slow comes between that read and the prompt. One conditional write of the turn row
    // for each turn. The write is refused for a row that has ended, so a worker that was slow (and
    // whose turn a redelivery has ended as never sent) does not send the prompt afterwards. A write
    // that fails leaves a prompt that was not sent, and the worker knows it.
    let marked: Awaited<ReturnType<CloudSession["markPromptSending"]>> | undefined;
    let markError: unknown;
    try {
      marked = await this.cloud.markPromptSending(rt, turnId, place.turnOrdinal);
    } catch (err) {
      markError = err;
    }
    if (marked === "ended") {
      await this.stopForEndedTurn(rt, turnId);
      return;
    }
    if (marked !== "marked") {
      await this.endUnsentTurn(rt, {
        turnId,
        launch: place.launch === true,
        afterSeq: place.afterSeq,
        sure: true,
        ...(trigger ? { trigger } : {}),
        cause: markError ?? new Error("the turn's row is gone"),
      });
      return;
    }

    // The third of the three reads (DL-7), right before the prompt is sent to Kiro. Only code that
    // runs without waiting stands between it and `engine.prompt` (the event handler is set up and
    // the prompt is written to the engine's pipe); the slow work of a turn's start, the writes of
    // its row and of the queue entry, and the sandbox and the load, is done before it. The read
    // itself is one GetItem, and a mark that lands during it is seen by the race below 2 seconds
    // later. A mark found here leaves the turn `running` with its `activeTurnId`, for the delete
    // command to end as failed with `session_deleted`.
    if (await this.markedBefore(rt, turnId, "prompt")) {
      await this.stopForDeleting(rt, turnId, trigger, "prompt");
      return;
    }

    // Writes run on one serialized chain; the first failure stops the chain
    // and is rethrown after the turn (the record is then retried).
    let chain: Promise<void> = Promise.resolve();
    let writeError: unknown = null;
    const write = (ev: NormalizedEvent): void => {
      chain = chain.then(async () => {
        if (writeError !== null) {
          return;
        }
        try {
          await this.cloud.writeEvent(rt, ev, this.now());
        } catch (err) {
          writeError = err;
        }
      });
    };

    // Kiro's own end of the turn, as this worker has seen it: its `turn_completion`. The answer to
    // `session/prompt` follows it, a few milliseconds later in the logs of real turns (median 7 ms,
    // at most 38 ms in 67 turns), but a worker that finds the mark in between must not leave a turn
    // that Kiro has completed to be failed by the delete.
    let completion: { stopReason?: string } | null = null;
    let completionEv: NormalizedEvent | null = null;
    const unsubscribe = engine.onUpdate((sessionId, update) => {
      if (sessionId !== cloudId) {
        return;
      }
      const ev = normalizeUpdate(rt.id, update, {
        turnId,
        hooks: { onUnmapped: () => this.metrics.count("RawEventsUnmapped") },
      });
      if (ev.type === "turn.completed" && !ev.replay) {
        completion = ev.stopReason ? { stopReason: ev.stopReason } : {};
        completionEv = ev;
      }
      for (const out of rt.coalescer.push(ev, this.now())) {
        write(out);
      }
    });

    // The answer to `session/prompt`, noted in the same step in which it is given, so that what the
    // worker had when it stopped listening can be read without waiting.
    let answered: TurnOutcome | null = null;
    const prompted: Promise<TurnOutcome> = engine.prompt(cloudId, text).then(
      (res): TurnOutcome =>
        (answered = {
          kind: "done",
          ...(res.stopReason ? { stopReason: res.stopReason } : {}),
        }),
      (error: unknown): TurnOutcome => (answered = { kind: "error", error }),
    );
    const cancels: Array<() => void> = [];
    const contenders: Promise<TurnOutcome>[] = [prompted];
    if (opts.remainingTimeMs) {
      const delay = Math.max(0, opts.remainingTimeMs() - this.detachMarginMs);
      contenders.push(
        new Promise<TurnOutcome>((resolve) => {
          cancels.push(this.timers.after(delay, () => resolve({ kind: "detach" })));
        }),
      );
    }
    // The third contender: the session's delete mark, read every MARK_POLL_MS.
    const following = this.followMark(rt.id, turnId);
    contenders.push(following.marked);
    let outcome: TurnOutcome;
    try {
      outcome = await Promise.race(contenders);
    } finally {
      following.stop();
      for (const cancel of cancels) {
        cancel();
      }
      unsubscribe();
    }
    // What ends the turn is decided from this moment, the one in which the worker stops listening,
    // and from nothing that comes later: the answer in hand wins, then Kiro's completion that was
    // seen (written, or among the events held). Writing the held events and reading the mark take
    // time, in which Kiro can send its completion and its answer; nobody hears the completion by
    // then, so an answer taken after the stop would leave a turn that reads completed and has no end
    // in its log. The 5 seconds of DL-6 hold: nothing here waits for the answer.
    const answeredAtStop = answered as TurnOutcome | null;
    const completedAtStop = completion as { stopReason?: string } | null;
    const endedAtStop: TurnOutcome | null =
      answeredAtStop ??
      (completedAtStop
        ? {
            kind: "done",
            ...(completedAtStop.stopReason ? { stopReason: completedAtStop.stopReason } : {}),
          }
        : null);
    for (const ev of rt.coalescer.flushAll()) {
      write(ev);
    }
    await chain;
    // The detach timer and the mark can both be true: a marked session is never handed to a
    // catch-up, which would only load the session that the delete command is about to remove. The
    // mark is looked for before a failed write is raised, so that a marked session is never kept
    // waiting for the queue's 15 minutes by an error here.
    // A connection that broke says nothing of the turn, which runs on in Kiro's sandbox: it is
    // followed as a detached turn is, and ends when Kiro says it ended. A mark found below still
    // ends it as the error did.
    if (outcome.kind === "error" && isConnectionLost(outcome.error)) {
      outcome = { kind: "detach", reason: "connection_lost" };
    }
    if (outcome.kind === "detach") {
      const at = await this.readMark(rt.id);
      if (at !== null) {
        outcome = { kind: "marked", at };
      }
    }
    let markedAt: string | null = null;
    if (outcome.kind === "marked") {
      markedAt = outcome.at;
      // The turn has ended by itself, and stays as it ended (design section 7, "The turn ends by
      // itself in the same second"), when it had ended at the stop. The delete command then finds
      // the turn ended. Otherwise the turn had not ended when the mark was seen, and the delete
      // ends it, whatever Kiro sends after that.
      if (endedAtStop) {
        outcome = endedAtStop;
      }
    }
    if (writeError !== null) {
      if (markedAt === null) {
        throw writeError;
      }
      // An error here would fail the message and keep the delete command behind it waiting for the
      // queue's 15 minutes: what cannot be written is logged and dropped.
      this.logger.warn("turn_events_dropped_for_delete_mark", {
        sessionId: rt.id,
        turnId,
        error: String(writeError),
      });
      // The turn is taken as completed and the event that says so may be the one that was dropped:
      // write it once more, and when that fails too the turn is left for the delete to end as failed,
      // so that the row and the log do not disagree.
      const lost = completionEv as NormalizedEvent | null;
      if (outcome.kind === "done" && lost) {
        let logged = false;
        try {
          logged = (await this.allEventsAfter(rt.id, place.afterSeq)).some(
            (e) => e.turnId === turnId && e.type === "turn.completed",
          );
        } catch {
          // Not known: write it again.
        }
        if (!logged) {
          try {
            await this.cloud.writeEvent(rt, lost, this.now());
          } catch (err) {
            this.logger.warn("turn_completion_not_written_for_delete_mark", {
              sessionId: rt.id,
              turnId,
              error: String(err),
            });
            outcome = { kind: "marked", at: markedAt };
          }
        }
      }
    }
    if (outcome.kind === "marked") {
      this.stopForMark(rt, turnId, outcome.at, "turn");
      return;
    }

    switch (outcome.kind) {
      case "done":
        this.cloud.applyMachine(rt, {
          kind: "prompt.response",
          stopReason: outcome.stopReason ?? "end_turn",
        });
        {
          const startedAt = rt.turnStartedAt;
          rt.activeTurnId = null;
          rt.turnStartedAt = null;
          if ((await this.cloud.persistSessionStatus(rt)) === "deleted") {
            await this.finishedAfterDelete(rt, turnId);
            return;
          }
          if (startedAt !== null) {
            this.metrics.duration("TurnDuration", this.now() - startedAt);
          }
        }
        await this.settle(rt, {
          sessionId: rt.id,
          turnId,
          outcome: "completed",
          stopReason: outcome.stopReason ?? "end_turn",
          afterSeq: place.afterSeq,
        });
        return;
      case "error":
        await this.failTurn(rt, outcome.error, "turn_failed", place.afterSeq);
        return;
      case "detach": {
        this.logger.info("turn_detached", {
          sessionId: rt.id,
          turnId,
          kiroSessionId: cloudId,
          ...(outcome.reason ? { reason: outcome.reason } : {}),
        });
        this.metrics.count("TurnDetached");
        await this.startCatchUp({
          kind: "catchUp",
          sessionId: rt.id,
          kiroSessionId: cloudId,
          turnId,
          afterSeq: place.afterSeq,
          attempt: 1,
          detachedAt: this.now(),
          turnOrdinal: place.turnOrdinal,
        });
        return;
      }
    }
  }

  /**
   * The third contender of a turn's race: read the session for the delete mark every
   * {@link MARK_POLL_MS} and win when it is there. One read at a time (the next is scheduled when the
   * last has answered), no read after {@link stop}, and nothing left on the timers then. A read that
   * fails counts as "no mark" ({@link readMark}) and is logged once for the turn.
   */
  private followMark(
    id: string,
    turnId: string,
  ): { marked: Promise<TurnOutcome>; stop: () => void } {
    let stopped = false;
    let cancel: (() => void) | undefined;
    let failureLogged = false;
    const onFailure = (err: unknown) => {
      if (!failureLogged) {
        failureLogged = true;
        this.logger.warn("mark_read_failed", { sessionId: id, turnId, error: String(err) });
      }
    };
    const marked = new Promise<TurnOutcome>((resolve) => {
      const look = async (): Promise<void> => {
        if (stopped) {
          return;
        }
        const at = await this.readMark(id, onFailure);
        if (stopped) {
          return;
        }
        if (at !== null) {
          resolve({ kind: "marked", at });
          return;
        }
        cancel = this.timers.after(MARK_POLL_MS, () => void look());
      };
      cancel = this.timers.after(MARK_POLL_MS, () => void look());
    });
    return {
      marked,
      stop() {
        stopped = true;
        cancel?.();
      },
    };
  }

  /**
   * The time of the session's delete mark when it is known to be marked, else null: "not known to be
   * marked" covers a session without the mark, one that is not there and a read that failed (which
   * `onFailure` hears of). A read that fails never stops the work: the next read looks again.
   */
  private async readMark(id: string, onFailure?: (err: unknown) => void): Promise<string | null> {
    try {
      return (await this.repo.getSession(id))?.deleteRequestedAt ?? null;
    } catch (err) {
      onFailure?.(err);
      return null;
    }
  }

  /**
   * A worker found the delete mark and stops: it has written what it held and does not settle,
   * harvest, drain or start a catch-up. The session stays as it is (`running` with its
   * `activeTurnId`), and the delete command behind it on the queue ends the turn and the session.
   * One info line with the ids and how old the mark was. The runtime is forgotten, as for `deleting`.
   */
  private stopForMark(
    rt: SessionRuntime,
    turnId: string,
    markedAt: string,
    stoppedIn: "turn" | "catch_up",
  ): void {
    this.logger.info("worker_stopped_for_delete_mark", {
      sessionId: rt.id,
      turnId,
      markAgeMs: Math.max(0, this.now() - Date.parse(markedAt)),
      stoppedIn,
    });
    this.forget(rt.id, rt.kiroSessionId);
  }

  /**
   * LOUD turn failure: a CloudTurnFailed metric, an error log, a client-visible
   * turn.failed event, and the session back to idle.
   */
  private async failTurn(
    rt: SessionRuntime,
    err: unknown,
    rawType = "turn_failed",
    afterSeq = 0,
  ): Promise<void> {
    if (rt.kiroSessionId && isKiroSessionNotFound(err, rt.kiroSessionId)) {
      await this.closeDeletedExternally(rt.id, { detectedBy: "turn", error: err });
      return;
    }
    const failedTurnId = rt.activeTurnId;
    if (await this.isDeleted(rt.id)) {
      await this.finishedAfterDelete(rt, failedTurnId);
      return;
    }
    // The row decides who ended the turn first: a failure that lost to a delete says nothing.
    if (
      failedTurnId &&
      (await this.repo.finishTurn(rt.id, failedTurnId, { status: "failed", stopReason: null })) ===
        "already_ended" &&
      (await this.isDeleted(rt.id))
    ) {
      await this.finishedAfterDelete(rt, failedTurnId);
      return;
    }
    this.metrics.count("CloudTurnFailed");
    this.logger.error("cloud_turn_failed", { sessionId: rt.id, rawType, error: String(err) });
    await this.cloud.writeEvent(
      rt,
      {
        type: "turn.failed",
        sessionId: rt.id,
        turnId: rt.activeTurnId,
        replay: false,
        rawType,
        failureReason: "error",
        payload: {
          source: "kas-engine",
          error: err instanceof KiroKeyUnavailableError ? err.message : String(err),
        },
      },
      this.now(),
    );
    this.cloud.applyMachine(rt, { kind: "prompt.error" });
    const startedAt = rt.turnStartedAt;
    rt.activeTurnId = null;
    rt.turnStartedAt = null;
    if ((await this.cloud.persistSessionStatus(rt)) === "deleted") {
      await this.finishedAfterDelete(rt, failedTurnId);
      return;
    }
    if (startedAt !== null) {
      this.metrics.duration("TurnDuration", this.now() - startedAt);
    }
    await this.settle(rt, {
      sessionId: rt.id,
      turnId: failedTurnId,
      outcome: "failed",
      afterSeq,
    });
  }

  /* -------------------------------- catch-up ------------------------------- */

  /**
   * A redelivered command finds the turn it carries still active: its first delivery stopped
   * before the turn ended. The turn's row says what the first worker had done (ADR 8kq404jn):
   *
   *  - a row that has ended: its worker stopped before it gave the session back. It is finished at
   *    once ({@link finishRecordedTurn}), not left to a catch-up that would keep the session
   *    `running` for 6 hours.
   *  - no row, or `not_sent`: Kiro never got the prompt. The turn ends once as failed
   *    ({@link endUnsentTurn}); nothing starts it again, since the first worker may still be alive.
   *    When the end is refused because that worker has just written `sending`, the turn is caught
   *    up like the next case.
   *  - `sending`: the prompt may have been sent. A catch-up looks for the turn at the place the
   *    row records (`turnOrdinal`). A replay that does not hold the turn there leaves the round
   *    pending, and the turn ends at {@link CATCH_UP_MAX_AGE_MS} as `catch_up_expired`; it is never
   *    given another turn's answer.
   *  - no field (an open row written by a worker of the version before the mark): nothing is known,
   *    and the catch-up has no place, so it takes the replay's last turn and writes nothing when that
   *    turn's text diverges from the log (`planCatchUp`). This is the only catch-up that starts
   *    without a place. It matters for as long as such a row can be open and its command can be
   *    delivered again: the 6 hours of a catch-up, and the 4 days that the command queue keeps a
   *    message that is not deleted, after the deploy that brings the field. Delete this branch, and
   *    the ordinal's `?` in {@link CatchUpMessage}, when that time has passed.
   */
  private async catchUpLeftover(
    rt: SessionRuntime,
    item: SessionMetaItem | null,
    ctx: { trigger?: TurnTrigger; launch?: boolean; turnId?: string; prompt?: string } = {},
  ): Promise<void> {
    if (item?.status !== "running" || !item.activeTurnId || !item.kiroSessionId) {
      return;
    }
    if (ctx.turnId !== undefined && ctx.turnId !== item.activeTurnId) {
      // A launch delivered again long after its own turn: the turn that runs now is another one,
      // and not this command's to end or to catch up. (A launch command of the version before
      // carries no turn id and cannot tell.)
      this.logger.info("launch_redelivered_for_another_turn", {
        sessionId: item.id,
        turnId: ctx.turnId,
        activeTurnId: item.activeTurnId,
      });
      return;
    }
    if (item.deleteRequestedAt !== undefined) {
      // A marked session is never handed to a catch-up: the delete command ends the turn.
      this.logger.info("catch_up_not_started_session_deleting", {
        sessionId: item.id,
        turnId: item.activeTurnId,
      });
      return;
    }
    const turnId = item.activeTurnId;
    let turn = await this.repo.getTurnSend(item.id, turnId);
    let send = sendOf(turn);
    this.logger.info("turn_redelivered", { sessionId: item.id, turnId, send });
    const which = {
      turnId,
      launch: ctx.launch === true,
      afterSeq: 0,
      ...(ctx.prompt !== undefined ? { prompt: ctx.prompt } : {}),
      ...(ctx.trigger ? { trigger: ctx.trigger } : {}),
    };
    if (turn !== null && turn.status !== "queued" && turn.status !== "running") {
      // The turn's row has ended and the session still runs it: the worker that ended it stopped
      // before it gave the session back. Finished now, not after a catch-up's 6 hours.
      await this.finishRecordedTurn(rt, { ...which, row: turn });
      return;
    }
    if (send === "never_sent") {
      const ended = await this.endUnsentTurn(rt, { ...which, sure: false });
      if (ended !== "may_be_sent") {
        return;
      }
      // The first worker marked the row `sending` between our read and our write.
      turn = await this.repo.getTurnSend(item.id, turnId);
      send = sendOf(turn);
    }
    await this.startCatchUp({
      kind: "catchUp",
      sessionId: item.id,
      kiroSessionId: item.kiroSessionId,
      turnId,
      afterSeq: 0,
      attempt: 1,
      detachedAt: this.now(),
      ...(send === "may_be_sent" && turn?.turnOrdinal !== undefined
        ? { turnOrdinal: turn.turnOrdinal }
        : {}),
    });
  }

  /**
   * Kiro never got a turn's prompt: end the turn once, as failed with `not_sent`, and the session
   * with it (a launch's session ends `failed`, any other goes back to `idle`). The order is the
   * order of what can be retried: each step is idempotent and the turn row, written first, is the
   * one the redelivery reads, so a worker that stops between two steps, or a write that fails,
   * leaves a turn that the next delivery finishes (it finds its row `failed` with `not_sent`).
   *
   *  1. The row: ended as failed. `sure` is a worker that has not sent the prompt and knows it
   *     (a write failed before it); otherwise (a redelivery) only a row that still says `not_sent`
   *     is ended, in one conditional write, so that of this worker and a first worker that is only
   *     slow, whose write of `sending` is refused for an ended row, one stands.
   *  2. A wake's items go back to pending, counted and not due for a while, or are dropped at the
   *     sixth try (`releaseUnsentWake`, ADR zkat313y), and a delayed drain is asked for when they
   *     are due. This comes before the session is given back, so that a send that fails brings
   *     the command back. The prompt on the queue is failed with `not_sent` (it writes a
   *     `turn.failed` of its own: the one end of the turn).
   *  3. A `turn.failed` is written unless the log has one for the turn already.
   *  4. The session goes back to `idle` (`failed` for a launch), with no active turn, when it still
   *     holds the turn: a later delivery that finishes this end leaves a session that moved on.
   *  5. The settle starts the next queued prompt and drains the inbox; it skips the wake's items
   *     while they are not due, so they cannot go round, and takes the others at once.
   *
   * A turn with no row gets a failed one, with the command's prompt (best effort), so that a later
   * delivery reads it as ended and does not start it.
   *
   * A marked or deleted session keeps its own way of ending the turn: nothing is ended here, and the
   * delete command does it (`session_deleted`), as for a turn that was stopped for the mark.
   *
   * Says `may_be_sent` when a redelivery's conditional end was refused because the row no longer
   * says `not_sent`; `stopped` when something else owns the end of the turn; `ended` otherwise.
   */
  private async endUnsentTurn(
    rt: SessionRuntime,
    turn: {
      turnId: string;
      launch: boolean;
      afterSeq: number;
      sure: boolean;
      trigger?: TurnTrigger;
      cause?: unknown;
      /** The prompt, for the failed row that a turn with no row gets. */
      prompt?: string;
    },
  ): Promise<"ended" | "may_be_sent" | "stopped"> {
    const { turnId, trigger } = turn;
    const id = rt.id;
    const session = await this.repo.getSession(id);
    if (session === null || isLockedStatus(session.status)) {
      await this.finishedAfterDelete(rt, turnId);
      return "stopped";
    }
    if (session.deleteRequestedAt !== undefined) {
      await this.stopForDeleting(rt, turnId, trigger, "turn_not_sent");
      return "stopped";
    }

    const patch = { status: "failed", stopReason: "not_sent" } as const;
    let end: UnsentTurnEnd = turn.sure
      ? await this.repo.finishTurn(id, turnId, patch)
      : await this.repo.endUnsentTurn(id, turnId, patch);
    if (end === "missing") {
      // No row: it gets a failed one, so that a later delivery of the command reads the turn as
      // ended and does not start it. Best effort: a row that can never be written must not bring
      // the command back for the 4 days the queue keeps it. A row that appeared meanwhile is ended
      // with the condition, as a row that was there.
      if ((await this.writeFailedRow(rt, turnId, turn.prompt, trigger)) === "exists") {
        end = await this.repo.endUnsentTurn(id, turnId, patch);
        if (end === "sent") {
          return "may_be_sent";
        }
      }
    }
    if (end === "sent") {
      return "may_be_sent";
    }
    if (end === "already_ended") {
      // Ended by someone. A turn that failed is finished here: this call's own earlier try
      // (`not_sent`), or the failure of a turn that could not load (the worker's `failTurn`, which
      // died before it gave the session back). One that completed was ended by the worker that had
      // sent the prompt, and a delete's ending (`session_deleted`) is the delete's: both are left.
      const row = await this.repo.getTurnSend(id, turnId);
      if (row?.status !== "failed" || row.stopReason?.startsWith("session_deleted")) {
        return "stopped";
      }
    }

    this.logger.error("turn_not_sent", {
      sessionId: id,
      turnId,
      launch: turn.launch,
      by: turn.sure ? "worker" : "redelivery",
      row: end,
      ...(turn.cause !== undefined ? { error: String(turn.cause) } : {}),
    });
    if (end !== "already_ended") {
      // Counted once: a try that finishes an earlier try's end (the row is `failed` already) is not another failure.
      this.metrics.count(turn.launch ? "CloudLaunchFailed" : "CloudTurnFailed");
    }

    if (trigger?.inboxIds && trigger.inboxIds.length > 0) {
      // Nobody got the items: each goes back to pending, not due for 1, 2, 4, 8 or 14 minutes by
      // the number of its unsent turns, and is dropped (`not_sent`) at the sixth. The drain that
      // takes them then is asked for here, before the session is given back, so that a send that
      // fails brings this command back; it is asked for also when an earlier try released them.
      // The settle's own drain skips them while they are not due, so it cannot send them round.
      const { dueAt } = await this.repo.releaseUnsentWake(id, trigger.inboxIds, turnId);
      if (dueAt !== null) {
        await this.settler.drainLater(id, dueAt);
      }
    }
    await failQueuedPrompt(this.queueDeps, id, turnId, { reason: "not_sent", source: "bridge" });
    if (!(await this.endedInLog(id, turnId, turn.afterSeq))) {
      await this.cloud.writeEvent(
        rt,
        {
          type: "turn.failed",
          sessionId: id,
          turnId,
          replay: false,
          rawType: "prompt_not_sent",
          failureReason: "error",
          payload: { source: "kiro-remote", reason: "not_sent", launch: turn.launch },
        },
        this.now(),
      );
    }

    if (session.activeTurnId === turnId) {
      // Given back only by the turn that holds it: a later delivery that finishes this end must
      // not touch a session that has moved on.
      if (turn.launch) {
        rt.machine = { session: "failed", turn: null };
      } else {
        rt.machine = { session: "running", turn: "running" };
        this.cloud.applyMachine(rt, { kind: "prompt.error" });
      }
      rt.activeTurnId = null;
      rt.turnStartedAt = null;
      if ((await this.cloud.persistSessionStatus(rt)) === "deleted") {
        await this.finishedAfterDelete(rt, turnId, { started: false });
        return "stopped";
      }
    }
    await this.settle(rt, {
      sessionId: id,
      turnId,
      outcome: turn.launch ? "session_failed" : "failed",
      // A redelivery does not know where the turn began, and the turn wrote no event worth harvesting.
      afterSeq: turn.sure ? turn.afterSeq : session.eventSeq,
    });
    return "ended";
  }

  /**
   * The failed row of a turn that Kiro never got and that had no row (ADR 8kq404jn), with the
   * prompt the command carries. Best effort: a write that fails is logged and the end goes on.
   * Says `exists` when a row appeared since the turn was found without one.
   */
  private async writeFailedRow(
    rt: SessionRuntime,
    turnId: string,
    prompt: string | undefined,
    trigger: TurnTrigger | undefined,
  ): Promise<"written" | "exists" | "not_written"> {
    const at = new Date(this.now()).toISOString();
    try {
      const written = await this.repo.putTurn({
        PK: sessionPk(rt.id),
        SK: turnSk(turnId),
        id: turnId,
        sessionId: rt.id,
        prompt: prompt ?? "",
        status: "failed",
        stopReason: "not_sent",
        startedAt: at,
        endedAt: at,
        metering: null,
        trigger: trigger ?? USER_TRIGGER,
        sendState: "not_sent",
      });
      return written === "exists" ? "exists" : "written";
    } catch (err) {
      this.logger.warn("unsent_turn_row_not_written", {
        sessionId: rt.id,
        turnId,
        error: String(err),
      });
      return "not_written";
    }
  }

  /**
   * A turn whose row is there when this delivery comes to start it, or that the session still runs
   * after its row ended: another delivery started it, and it is never started again. What that
   * delivery's end left undone is finished here, each step idempotent:
   *
   *  - a row that failed with `not_sent`, or is open and `not_sent`: the end of a turn Kiro never got
   *    ({@link endUnsentTurn}), which finds the row ended and does the rest;
   *  - a row that ended otherwise: its `turn.failed` when the log has none, the session given back
   *    when it still holds the turn, and the settle (the harvest, the queue and the inbox) again;
   *  - an open row that the session no longer holds: its worker gave the session back and stopped
   *    before its settle ended the row, which would read `running` for ever. It ends as the log
   *    says (`turn.completed` there, or `turn.failed`; completed when neither, since a worker gives
   *    a failed turn back only after it has ended the row), then as above.
   *
   * A deleted session keeps its own way of ending the turn. So does a marked one, for the turn
   * it holds; an open row that a marked session no longer holds is ended as its log says, since
   * the delete ends only the turn it finds held.
   *
   * It can run more than once for a turn, and the second run changes nothing: the row's first
   * ending stands, the end's event is written only when the log has none, the session is given
   * back only while it holds the turn, a queued prompt is claimed by one drain, and the harvest is
   * idempotent.
   */
  private async finishRecordedTurn(
    rt: SessionRuntime,
    turn: {
      turnId: string;
      row: TurnSend;
      launch: boolean;
      afterSeq: number;
      trigger?: TurnTrigger;
      prompt?: string;
    },
  ): Promise<void> {
    const { turnId, row, trigger } = turn;
    const id = rt.id;
    const session = await this.repo.getSession(id);
    if (session === null || isLockedStatus(session.status)) {
      await this.finishedAfterDelete(rt, turnId);
      return;
    }
    if (session.deleteRequestedAt !== undefined) {
      // The delete ends the turn the session holds. An open row that it no longer holds would be
      // ended by nobody: it ends as its log says, and the delete does the rest (the queue, the wakes).
      const open = row.status === "queued" || row.status === "running";
      if (open && session.activeTurnId !== turnId) {
        const events = (await this.allEventsAfter(id, 0)).filter((e) => e.turnId === turnId);
        const failedOnly =
          events.some((e) => e.type === "turn.failed" && e.rawType !== "operation_rejected") &&
          !events.some((e) => e.type === "turn.completed");
        const unsent = row.sendState === "not_sent";
        await this.repo.finishTurn(id, turnId, {
          status: unsent || failedOnly ? "failed" : "completed",
          stopReason: unsent ? "not_sent" : failedOnly ? null : "end_turn",
        });
      }
      await this.stopForDeleting(rt, turnId, trigger, "turn_recorded");
      return;
    }
    if (row.stopReason?.startsWith("session_deleted")) {
      // A delete ended it: the delete's own way, which gives the session back (or closes it).
      return;
    }
    const open = row.status === "queued" || row.status === "running";
    if (
      (row.status === "failed" && row.stopReason === "not_sent") ||
      (open && row.sendState === "not_sent")
    ) {
      // Where the turn began is not known to this delivery: its end is looked for in the whole log.
      // An open row has only been read here: its end is conditional on `not_sent`, so that a worker
      // that is about to send the prompt, and writes `sending` first, keeps its turn.
      const ended = await this.endUnsentTurn(rt, { ...turn, afterSeq: 0, sure: !open });
      if (ended === "may_be_sent") {
        const fresh = await this.repo.getTurnSend(id, turnId);
        if (fresh !== null && fresh.sendState !== "not_sent") {
          await this.finishRecordedTurn(rt, { ...turn, row: fresh });
        }
      }
      return;
    }
    const held = session.activeTurnId === turnId;
    if (open && held) {
      // Another delivery wrote the row and may have sent the prompt (`sending`, or a row of the
      // version before): not this delivery's to decide. A catch-up follows it, at its place when
      // the row records one. Only a put that races another delivery of the same turn comes here.
      if (session.kiroSessionId) {
        await this.startCatchUp({
          kind: "catchUp",
          sessionId: id,
          kiroSessionId: session.kiroSessionId,
          turnId,
          afterSeq: 0,
          attempt: 1,
          detachedAt: this.now(),
          ...(row.sendState === "sending" && row.turnOrdinal !== undefined
            ? { turnOrdinal: row.turnOrdinal }
            : {}),
        });
      }
      return;
    }
    const events = (await this.allEventsAfter(id, 0)).filter((e) => e.turnId === turnId);
    const completedEv = events.find((e) => e.type === "turn.completed");
    const failedEv = events.find(
      (e) => e.type === "turn.failed" && e.rawType !== "operation_rejected",
    );
    let failed = row.status === "failed";
    let stopReason = row.stopReason;
    if (open) {
      failed = failedEv !== undefined && completedEv === undefined;
      const said = (completedEv?.payload as { stopReason?: string } | undefined)?.stopReason;
      // The settle below ends the row with this outcome.
      stopReason = failed ? null : (said ?? "end_turn");
    }
    this.logger.info("turn_finished_by_redelivery", {
      sessionId: id,
      turnId,
      status: row.status,
      held,
    });
    if (failed && failedEv === undefined) {
      await this.cloud.writeEvent(
        rt,
        {
          type: "turn.failed",
          sessionId: id,
          turnId,
          replay: false,
          rawType: "turn_failed",
          failureReason: "error",
          payload: { source: "kiro-remote", reason: stopReason ?? "turn_failed" },
        },
        this.now(),
      );
    }
    if (held) {
      rt.machine = { session: "running", turn: "running" };
      this.cloud.applyMachine(
        rt,
        failed
          ? { kind: "prompt.error" }
          : { kind: "prompt.response", stopReason: stopReason ?? "end_turn" },
      );
      rt.activeTurnId = null;
      rt.turnStartedAt = null;
      if ((await this.cloud.persistSessionStatus(rt)) === "deleted") {
        await this.finishedAfterDelete(rt, turnId, { started: false });
        return;
      }
    }
    await this.settle(rt, {
      sessionId: id,
      turnId,
      outcome: failed ? "failed" : "completed",
      ...(stopReason ? { stopReason } : {}),
      // Where the turn began is not known here: the harvest reads the whole log (it is idempotent).
      afterSeq: 0,
    });
  }

  /**
   * The worker's write of `sending` was refused: the turn's row has ended, which only a delete (the
   * session is deleted, and the delete ended the turn) or a redelivery's end of an unsent turn does,
   * and a redelivery cannot run while this worker does (the queue holds the group's next message
   * for the visibility timeout, which is the function's timeout). The prompt is not sent. A deleted
   * session is finished as for any late worker; otherwise whoever ended the turn owns the rest.
   */
  private async stopForEndedTurn(rt: SessionRuntime, turnId: string): Promise<void> {
    const session = await this.repo.getSession(rt.id);
    this.logger.warn("prompt_not_sent_turn_already_ended", {
      sessionId: rt.id,
      turnId,
      status: session?.status ?? null,
    });
    if (session === null || isLockedStatus(session.status)) {
      await this.finishedAfterDelete(rt, turnId, { started: false });
      return;
    }
    this.forget(rt.id, rt.kiroSessionId);
  }

  /** Start the durable catch-up execution for a detached turn. */
  private async startCatchUp(msg: CatchUpMessage): Promise<void> {
    if (!this.scheduler) {
      throw new Error("no catch-up scheduler configured (set CATCH_UP_FUNCTION_ARN)");
    }
    await this.scheduler.start(msg);
    this.logger.info("catch_up_started", { sessionId: msg.sessionId, turnId: msg.turnId });
  }

  /**
   * One catch-up round for a detached turn: load the remote session, append
   * the replayed events the log is missing, and settle the turn once the
   * replay reaches `turn_end`. Idempotent (the event log is the ledger) and
   * never schedules anything: the durable catch-up execution decides what
   * happens next.
   */
  async catchUpOnce(msg: CatchUpMessage): Promise<CatchUpResult> {
    try {
      return await this.runCatchUpOnce(msg);
    } finally {
      this.metrics.flush();
    }
  }

  private async runCatchUpOnce(msg: CatchUpMessage): Promise<CatchUpResult> {
    const id = msg.sessionId;
    const { rt, item } = await this.refresh(id);
    const fields = { sessionId: id, turnId: msg.turnId, attempt: msg.attempt };
    if (
      !item ||
      item.status === "deleted" ||
      item.status === "failed" ||
      item.activeTurnId !== msg.turnId
    ) {
      this.logger.info("catch_up_stale", { ...fields, status: item?.status ?? null });
      // A session found deleted gets the turn its delete interrupted ended, if the delete did not.
      await this.endInterruptedTurn(rt, item);
      return { state: "stale", eventsWritten: 0 };
    }
    if (item.deleteRequestedAt !== undefined) {
      // Marked before this round began: it writes nothing, settles nothing and no round follows.
      this.stopForMark(rt, msg.turnId, item.deleteRequestedAt, "catch_up");
      return { state: "stale", eventsWritten: 0 };
    }

    if (this.now() - msg.detachedAt > CATCH_UP_MAX_AGE_MS) {
      this.metrics.count("CatchUpExpired");
      await this.failTurn(
        rt,
        new Error(`turn did not finish within ${CATCH_UP_MAX_AGE_MS} ms of detaching`),
        "catch_up_expired",
        msg.afterSeq,
      );
      return { state: "expired", eventsWritten: 0 };
    }

    const updates: unknown[] = [];
    try {
      // Without a key this round fails like one that Kiro did not answer: the next one tries again.
      const apiKey = await this.keyOf(item);
      await this.withEngine(apiKey, async (engine, home) => {
        const unsubscribe = engine.onUpdate((sessionId, update) => {
          if (sessionId === msg.kiroSessionId) {
            updates.push(update);
          }
        });
        await engine.initialize();
        await engine.loadRemote(msg.kiroSessionId, home.workspace);
        unsubscribe();
      });
    } catch (err) {
      if (isKiroSessionNotFound(err, msg.kiroSessionId)) {
        // Kiro no longer has the session, so the turn will never end: close the record, which
        // fails the turn and the queue behind it.
        await this.closeDeletedExternally(id, { detectedBy: "catch_up", error: err });
        return { state: "stale", eventsWritten: 0 };
      }
      this.logger.warn("catch_up_load_failed", { ...fields, error: String(err) });
      return { state: "load_failed", eventsWritten: 0 };
    }

    const recorded = (await this.allEventsAfter(id, msg.afterSeq))
      .filter((e) => e.turnId === msg.turnId)
      .map((e) => e.payload as NormalizedEvent);
    const plan = planCatchUp({
      sessionId: id,
      turnId: msg.turnId,
      updates,
      recorded,
      ...(msg.turnOrdinal !== undefined ? { turnOrdinal: msg.turnOrdinal } : {}),
      onUnmapped: () => this.metrics.count("RawEventsUnmapped"),
    });
    if (plan.mismatch) {
      this.logger.warn("catch_up_segment_mismatch", fields);
    }
    // The session was read before the engine loaded Kiro's replay, which can take a while (up to a
    // minute for each call to Kiro): a delete that landed meanwhile has ended this turn, and what the
    // replay adds would follow its ending; a mark that landed meanwhile means the delete command is
    // about to. This read, right before the round's first write, is the second look at the mark: the
    // first is the read at the start of the round. What is left is the few milliseconds of the
    // writes below, and a turn that ends in them stays completed (the same second as for a followed
    // turn). The delete command does not wait for a round (it runs in its own group while the turn
    // is detached), so a round that misses the mark delays nothing of DL-9: it only must not write
    // after the delete.
    const latest = await this.repo.getSession(id);
    if (latest !== null && isLockedStatus(latest.status)) {
      await this.finishedAfterDelete(rt, msg.turnId);
      return { state: "stale", eventsWritten: 0 };
    }
    if (latest?.deleteRequestedAt !== undefined) {
      this.stopForMark(rt, msg.turnId, latest.deleteRequestedAt, "catch_up");
      return { state: "stale", eventsWritten: 0 };
    }
    for (const ev of plan.events) {
      await this.cloud.writeEvent(rt, ev, this.now());
    }

    if (!plan.ended) {
      this.logger.info("catch_up_pending", {
        ...fields,
        turnFound: plan.turnFound,
        steeringQueued: recorded.some(
          (e) => e.type === "session.info" && e.kind === "steering_queued",
        ),
        ...(msg.turnOrdinal !== undefined ? { turnOrdinal: msg.turnOrdinal } : {}),
        replayTurns: plan.replayTurns,
        eventsWritten: plan.events.length,
      });
      return { state: "pending", eventsWritten: plan.events.length };
    }
    this.cloud.applyMachine(rt, {
      kind: "prompt.response",
      stopReason: plan.stopReason ?? "end_turn",
    });
    rt.activeTurnId = null;
    rt.turnStartedAt = null;
    if ((await this.cloud.persistSessionStatus(rt)) === "deleted") {
      await this.finishedAfterDelete(rt, msg.turnId);
      return { state: "stale", eventsWritten: plan.events.length };
    }
    this.metrics.count("CatchUpCompleted");
    this.logger.info("catch_up_completed", { ...fields, eventsWritten: plan.events.length });
    await this.settle(rt, {
      sessionId: id,
      turnId: msg.turnId,
      outcome: "completed",
      stopReason: plan.stopReason ?? "end_turn",
      afterSeq: msg.afterSeq,
    });
    return { state: "completed", eventsWritten: plan.events.length };
  }

  /**
   * Every event with seq > afterSeq. One Query returns at most 1 MB, so page
   * on the last seq until a page comes back empty.
   */
  private async allEventsAfter(id: string, afterSeq: number): Promise<EventItem[]> {
    const all: EventItem[] = [];
    let after = afterSeq;
    for (;;) {
      const page = await this.repo.queryEvents(id, after);
      const last = page[page.length - 1];
      if (!last) {
        return all;
      }
      all.push(...page);
      after = last.seq;
    }
  }

  /* -------------------------------- delete --------------------------------- */

  /**
   * Delete the cloud session in Kiro and close the record when Kiro has confirmed it (design 5.5, ADR
   * 25z69sk5). In order:
   *
   *  - A session that is `deleted` already is not asked again: what its first delete left undone is
   *    finished. A session with no Kiro id has nothing to confirm and is closed at once.
   *  - Otherwise Kiro is asked: `session/delete`, and when that fails a `session/load` in the same
   *    engine. Confirmed is a delete that succeeded, or a load that says the session does not exist
   *    ({@link isKiroSessionNotFound}). The record is closed, as a plain delete.
   *  - A login with no usable key (DL-19) can't ask, so the record is closed at once as `unconfirmed`.
   *  - Any other failure, including a key that could not be read this time (DL-20), leaves the
   *    session as it is, ends the turn the delete interrupted (once: a turn that has ended stays
   *    ended), and either closes the record as `unconfirmed` when the attempt fails later than
   *    {@link DELETE_RETRY_WINDOW_MS} after the mark, or asks the queue to deliver the command again
   *    after the age of the mark, held between 30 seconds and 15 minutes ({@link deleteRetryWaitMs}).
   *    A mark that is not known (a write that failed and a record that can't be read) gives no age:
   *    the command fails as it did before and comes back after the queue's 15 minutes. Every
   *    delivery asks Kiro first, so a command that comes late, or that the reconcile sent again,
   *    still gets its chance.
   */
  private async markDeleted(id: string, source: FeedSource): Promise<void> {
    const { rt, item } = await this.refresh(id);
    try {
      await this.deleteAttempt(id, source, rt, item);
    } catch (err) {
      if (err instanceof DeleteNotConfirmedError) {
        throw err;
      }
      // Any other failure of an attempt (a write that is throttled after Kiro confirmed, or while the
      // turn ends) sets the wait too whenever the mark is known (DL-27); without a mark the command
      // fails as it did and comes back after the queue's 15 minutes. The error stays in the log.
      const age = markAgeOf(item, this.now());
      if (age === null) {
        throw err;
      }
      this.logger.warn("delete_attempt_failed", {
        sessionId: id,
        markAgeMs: age,
        error: String(err),
      });
      throw new DeleteNotConfirmedError(id, deleteRetryWaitMs(age));
    }
  }

  /** One attempt of {@link markDeleted}, on the session as it was read. */
  private async deleteAttempt(
    id: string,
    source: FeedSource,
    rt: SessionRuntime,
    item: SessionMetaItem | null,
  ): Promise<void> {
    const kiroSessionId = rt.kiroSessionId;
    if (item?.status === "deleted" || !kiroSessionId) {
      await this.finishDelete(id, source, "session_deleted");
      return;
    }
    const failure = await this.askKiroToDelete(item, kiroSessionId);
    if (failure === null) {
      await this.finishDelete(id, source, "session_deleted");
      return;
    }
    if (failure.cause === "no_key") {
      await this.closeUnconfirmed(id, source, "no_key", kiroSessionId, item);
      return;
    }
    const age = markAgeOf(item, this.now());
    this.metrics.count("DeleteNotConfirmed", 1, { cause: failure.cause });
    this.logger.warn("delete_not_confirmed", {
      sessionId: id,
      kiroSessionId,
      cause: failure.cause,
      markAgeMs: age,
      error: String(failure.error),
    });
    if (age !== null && age > DELETE_RETRY_WINDOW_MS) {
      await this.closeUnconfirmed(id, source, "window", kiroSessionId, item);
      return;
    }
    // The first attempt that fails ends the turn and the queued prompts were failed by the command
    // before it asked Kiro; a later attempt finds both ended and writes nothing (DL-18, design 5.6).
    const turnId = item?.activeTurnId ?? rt.activeTurnId;
    if (turnId) {
      await this.endTurnOfDeleted(rt, turnId, "session_deleted");
    }
    if (age === null) {
      throw new Error(
        `the delete of session ${id} is not confirmed by Kiro and its mark is not known`,
      );
    }
    throw new DeleteNotConfirmedError(id, deleteRetryWaitMs(age));
  }

  /**
   * One attempt to have Kiro delete a session, and what it came to: `null` when Kiro has confirmed
   * that the session is gone, otherwise why not. A failed `session/delete` is followed by a
   * `session/load` in the same engine: only its answer "not found" (the session does not exist) is
   * a confirmation, and any other answer, or none, leaves the failure of the delete. No call is made
   * for a login with no usable key (`no_key`); a key that could not be read this time is
   * `key_unreadable`.
   */
  private async askKiroToDelete(
    item: SessionMetaItem | null,
    kiroSessionId: string,
  ): Promise<{ cause: "no_key" | "key_unreadable" | "kiro"; error: unknown } | null> {
    let apiKey: string;
    try {
      apiKey = await this.keyOf(item);
    } catch (error) {
      if (error instanceof KiroKeyUnavailableError) {
        return { cause: error.reason === "no_key" ? "no_key" : "key_unreadable", error };
      }
      throw error;
    }
    try {
      await this.withEngine(apiKey, async (engine, home) => {
        await engine.initialize();
        try {
          await engine.deleteRemote(kiroSessionId);
        } catch (deleteError) {
          try {
            await engine.loadRemote(kiroSessionId, home.workspace);
          } catch (loadError) {
            if (isKiroSessionNotFound(loadError, kiroSessionId)) {
              this.logger.info("delete_confirmed_by_load", { kiroSessionId });
              return;
            }
          }
          throw deleteError;
        }
      });
      return null;
    } catch (error) {
      return { cause: "kiro", error };
    }
  }

  /**
   * Close the record of a delete that Kiro never confirmed, as `unconfirmed` (DL-19): the session may
   * live on in Kiro, and what a client reads says to look in Kiro Web. A line at warn and a metric
   * that should stay at zero; ids only.
   */
  private async closeUnconfirmed(
    id: string,
    source: FeedSource,
    why: "no_key" | "window",
    kiroSessionId: string,
    item: SessionMetaItem | null,
  ): Promise<void> {
    this.metrics.count("DeletesUnconfirmed", 1, { why });
    this.logger.warn("delete_unconfirmed", {
      sessionId: id,
      kiroSessionId,
      why,
      markAgeMs: markAgeOf(item, this.now()),
    });
    await this.finishDelete(id, source, "session_deleted", "unconfirmed");
  }

  /**
   * What closing a session's record takes once its cloud session is gone (deleted by the caller, or
   * found deleted outside kiro-remote): the row is `deleted`, the runtime forgotten, the pending
   * wakes dropped with `reason`, and the waits removed. The queued prompts were failed before.
   */
  private async finishDelete(
    id: string,
    source: FeedSource,
    reason: "session_deleted" | "session_deleted_externally",
    closedAs?: "unconfirmed",
  ): Promise<void> {
    const { rt } = await this.refresh(id);
    const kiroSessionId = rt.kiroSessionId;
    this.cloud.learnDeleted(rt);
    // A session that is deleted already keeps what its first delete wrote (`deletedReason`, and
    // `deletedTurnId`: the turn this write found running, read at the version it replaces).
    const { result, before } = await this.repo.patchSession(id, (item) => ({
      status: "deleted",
      activeTurnId: null,
      ...(item.activeTurnId ? { deletedTurnId: item.activeTurnId } : {}),
      // `external` only when it is true (DL-22): a mark that landed while this close ran makes the
      // delete ours, so the item this write replaces decides.
      ...(reason === "session_deleted_externally" && item.deleteRequestedAt === undefined
        ? { deletedReason: "external" as const }
        : closedAs === "unconfirmed"
          ? { deletedReason: "unconfirmed" as const }
          : {}),
    }));
    if (result === "written" && before?.deleteRequestedAt !== undefined) {
      // The time from the mark to `deleted`, counted by the write that made it so: a session that was
      // deleted without a mark, and a delete that finds the session deleted, count nowhere.
      this.metrics.duration(
        "TimeToDeleted",
        Math.max(0, this.now() - Date.parse(before.deleteRequestedAt)),
      );
    }
    // The turn the delete interrupted ends here, as failed, so that no turn row reads `running` for
    // ever. It is read back from the row, not from this call's own write: a redelivered delete, or a
    // write that was sent twice, finds the session deleted already and still ends the turn the first
    // write recorded. Ending it twice is harmless (the first ending stands). A failure is not
    // swallowed: the command is delivered again.
    await this.endInterruptedTurn(rt, await this.repo.getSession(id));
    this.forget(id, kiroSessionId);
    // An automatic close drops the wakes with its own reason (`auto_closed`): they are dropped here,
    // where it is carried out, and not where it was decided (DL-16).
    await this.settler.dropPending(id, source === "webhook" ? "auto_closed" : reason);
    // No wait outlives its session: each goes with its own wait.removed event (docs/github.md). A
    // failure here must not fail the deletion: the scheduled sweep removes the waits of a deleted
    // session on its next run.
    try {
      const removed = await this.repo.deleteSessionWaits(id, { source });
      if (removed > 0) {
        this.logger.info("session_waits_removed", { sessionId: id, waits: removed });
      }
    } catch (err) {
      this.logger.warn("session_waits_remove_failed", { sessionId: id, error: String(err) });
    }
  }

  /* ------------------------ deleted outside kiro-remote --------------------- */

  /**
   * Kiro answered that the session does not exist (see {@link isKiroSessionNotFound}): it was
   * deleted outside kiro-remote. Close the record the way a delete does, with what a client needs
   * to see why: the turn in flight fails, every queued prompt fails with
   * `session_deleted_externally`, a `session.info` event says so on the event log, and the session
   * reads `deleted` with `deletedReason: "external"`. Nothing is sent to Kiro.
   */
  private async closeDeletedExternally(
    id: string,
    why: { detectedBy: "turn" | "catch_up" | "reconcile"; error: unknown },
  ): Promise<void> {
    const { rt, item } = await this.refresh(id);
    if (!item) {
      return;
    }
    if (item.status === "deleted") {
      // Deleted already, by the caller or by an earlier try of this close that did not get to its
      // end: finish what a delete leaves (the turn it interrupted, the wakes, the waits). Each step
      // is a no-op the second time.
      await this.finishDelete(
        id,
        "bridge",
        item.deletedReason === "external" ? "session_deleted_externally" : "session_deleted",
      );
      return;
    }
    // `external` only when it is true (DL-22): with the mark the delete was ours, and Kiro no longer
    // having the session means that our delete (or an earlier try of it) went through.
    const ours = item.deleteRequestedAt !== undefined;
    const reason = ours ? "session_deleted" : "session_deleted_externally";
    if (ours) {
      this.logger.info("session_gone_after_delete_mark", {
        sessionId: id,
        detectedBy: why.detectedBy,
        error: String(why.error),
      });
    } else {
      this.logger.warn("session_deleted_externally", {
        sessionId: id,
        detectedBy: why.detectedBy,
        error: String(why.error),
      });
      this.metrics.count("SessionsDeletedExternally", 1, { detectedBy: why.detectedBy });
    }

    const turnId = item.activeTurnId ?? rt.activeTurnId;
    if (turnId) {
      await this.endTurnOfDeleted(rt, turnId, reason);
    }
    if (!ours) {
      await this.cloud.writeEvent(
        rt,
        {
          type: "session.info",
          sessionId: id,
          turnId: null,
          replay: false,
          rawType: "session_deleted_externally",
          kind: "session_deleted_externally",
          payload: { detectedBy: why.detectedBy },
        },
        this.now(),
      );
    }
    const failed = await failOpenQueuedPrompts(this.queueDeps, id, { reason, source: "bridge" });
    if (failed > 0) {
      this.metrics.count("QueuedPromptsFailed", failed, { reason });
    }
    await this.finishDelete(id, "bridge", reason);
  }

  /**
   * The scheduled reconcile, first half. From one scan of the table (the same pages as ever):
   *
   *  - for each session that is not `deleted` and whose mark is older than
   *    {@link DELETE_RESEND_AFTER_MS}, whatever its status and outside the limit below, a `delete`
   *    command (DL-21, design 5.1): its own command was lost, since a delete is tried for less
   *    time than that. It gets one attempt, as every delete that fails later than
   *    {@link DELETE_RETRY_WINDOW_MS} after the mark does, and the record is closed as `unconfirmed`
   *    if that fails;
   *  - for each idle session that has a Kiro session, a `reconcile` command, least recently updated
   *    first and at most {@link RECONCILE_MAX_SESSIONS}.
   *
   * The commands are grouped by session, so each runs in order with that session's other commands,
   * and the consumer's reserved concurrency bounds how many ask Kiro at once.
   */
  private async reconcileAll(): Promise<void> {
    if (!this.commandQueue) {
      this.logger.warn("reconcile_no_command_queue");
      return;
    }
    const { idle, lostDeletes } = await this.repo.listSessionsToReconcile(
      RECONCILE_MAX_SESSIONS,
      new Date(this.now() - DELETE_RESEND_AFTER_MS).toISOString(),
    );
    const run = ulid();
    for (const s of lostDeletes) {
      await this.commandQueue.enqueue({
        kind: "delete",
        sub: s.createdBy,
        sessionId: s.id,
        commandId: `resend-${run}-${s.id}`,
        source: "bridge",
      });
      this.metrics.count("DeletesResent");
      this.logger.warn("delete_resent", {
        sessionId: s.id,
        markAgeMs: Math.max(0, this.now() - Date.parse(s.deleteRequestedAt)),
      });
    }
    for (const s of idle) {
      await this.commandQueue.enqueue({
        kind: "reconcile",
        sub: s.createdBy,
        sessionId: s.id,
        commandId: `reconcile-${run}-${s.id}`,
      });
    }
    this.logger.info("reconcile_requested", {
      sessions: idle.length,
      deletesResent: lostDeletes.length,
    });
  }

  /**
   * The scheduled reconcile, second half: ask Kiro whether one idle session still exists (a
   * `session/load`, the call a follow-up makes first). Only a definite not-found closes the record;
   * a timeout, a transport or service error leaves it for the next run and is not retried, since
   * the next run is the retry. So does a key that cannot be read. No other login's key is asked:
   * to that one, Kiro would say that the session does not exist.
   */
  private async reconcile(id: string): Promise<void> {
    const { item } = await this.refresh(id);
    if (item?.status !== "idle" || !item.kiroSessionId) {
      this.logger.info("reconcile_skip", { sessionId: id, status: item?.status ?? null });
      return;
    }
    const kiroSessionId = item.kiroSessionId;
    this.metrics.count("SessionsReconciled");
    try {
      const apiKey = await this.keyOf(item);
      await this.withEngine(apiKey, async (engine, home) => {
        await engine.initialize();
        await engine.loadRemote(kiroSessionId, home.workspace);
      });
    } catch (err) {
      if (isKiroSessionNotFound(err, kiroSessionId)) {
        await this.closeDeletedExternally(id, { detectedBy: "reconcile", error: err });
        return;
      }
      this.logger.warn("reconcile_check_failed", { sessionId: id, error: String(err) });
    }
  }

  /**
   * A caller's delete writes the mark when it is missing (once, by the repository: a second
   * delivery and a deleted session leave it alone), before anything asks Kiro. A write that fails
   * must not stop the delete, so it is logged and the delete goes on. (An automatic close is
   * different: it does not go on without knowing, see {@link carryOutClose}.)
   */
  private async markForDelete(id: string): Promise<void> {
    try {
      await this.repo.markDeleteRequested(id);
    } catch (err) {
      this.logger.warn("delete_mark_write_failed", { sessionId: id, error: String(err) });
    }
  }

  /**
   * A delete goes ahead while prompts are queued, after it has failed each of them (visibly,
   * reason `session_deleted`): a caller's delete, an automatic close once its mark is written or
   * found, and any delete that finds the mark (DL-5). A close that has not written the mark never
   * gets here with a prompt queued: it is put off first ({@link carryOutClose}).
   */
  private async failQueuedPromptsForDelete(id: string, source: FeedSource | undefined) {
    const open = await openQueuedPrompts({ repo: this.repo }, id);
    if (open.length === 0) {
      return;
    }
    const failed = await failOpenQueuedPrompts(this.queueDeps, id, {
      reason: "session_deleted",
      source: source ?? "rest",
    });
    this.logger.info("queued_prompts_failed_on_delete", { sessionId: id, failed });
    this.metrics.count("QueuedPromptsFailed", failed, { reason: "session_deleted" });
  }

  /**
   * An automatic close (a `delete` command with source `webhook`), carried out only for the turn
   * it was decided after (`afterTurnId`; DL-14, DL-15, design 5.4, ADR tdqj4fjt). In order:
   *
   *  1. A session that carries the mark is closed whatever its turn did, and a redelivered close
   *     that finds it asks none of the questions below. The look can fail or be late: every later
   *     write of this close tells the mark too (a refusal as `already`, a put-off as `marked`).
   *  2. A prompt is queued: the close is put off (`closeAfterQueue`), and the settle of the last
   *     queued turn decides again. A prompt that is queued after this look and before the mark
   *     fails with `session_deleted` once the mark is written (a few milliseconds; the design's
   *     5.4 accepts it): the mark is written on the status and the turn alone.
   *  3. The mark is written with two conditions of the write itself: the session is `idle` and
   *     `afterTurnId` is still its last turn. Written: the close is a delete like any other.
   *  4. Refused as `not_idle`: a turn runs, followed or detached. The close is put off with
   *     `closeAfterQueue`, written only while the session is still in the status found. When the
   *     turn ended in that moment the write is refused (`moved`) and the close looks again; the
   *     settle of the turn reads the flag otherwise.
   *  5. Refused as `later_turn`: another turn ran and ended. The decision is asked for again, for
   *     the session's last turn, with the message that the end of a post-merge turn sends. What
   *     ends it: the next decision names the turn that is last when it is made, and is refused only
   *     when yet another turn has started since, so it goes round once for each turn that a person
   *     or a wake starts, and not otherwise.
   *
   * An error of the mark's write is not "not marked": the write may have landed and nothing else
   * stands behind a close, so the command fails and comes back.
   */
  private async carryOutClose(command: Extract<Command, { kind: "delete" }>): Promise<void> {
    const id = command.sessionId;
    const afterTurnId = command.afterTurnId;
    for (let round = 1; round <= CLOSE_ROUNDS; round++) {
      const markedAt = await this.readMark(id, (err) =>
        this.logger.warn("mark_read_failed", { sessionId: id, error: String(err) }),
      );
      if (markedAt !== null) {
        await this.finishClose(command);
        return;
      }
      if ((await openQueuedPrompts({ repo: this.repo }, id)).length > 0) {
        const owed = await this.repo.markCloseOwed(id, { sinceTurnId: afterTurnId });
        if (owed === "written") {
          this.closePutOff(id, "prompt_queued", { turnId: afterTurnId ?? null });
          await this.settler.drainQueue(id);
          return;
        }
        if (owed === "moved") {
          continue;
        }
        if (owed === "marked") {
          this.logger.info("auto_close_not_deferred_mark_found", { sessionId: id });
        }
        await this.finishClose(command);
        return;
      }
      const mark = await this.repo.markDeleteRequested(id, { afterTurnId });
      switch (mark.result) {
        case "written":
        case "already":
        case "deleted":
        case "missing":
          this.logger.info("auto_close_carried_out", {
            sessionId: id,
            afterTurnId: afterTurnId ?? null,
            mark: mark.result,
          });
          await this.finishClose(command);
          return;
        case "not_idle": {
          const owed = await this.repo.markCloseOwed(id, {
            whileStatus: mark.status ?? "running",
            sinceTurnId: afterTurnId,
          });
          if (owed === "written") {
            this.closePutOff(id, "turn_running", { status: mark.status ?? null });
            return;
          }
          if (owed === "moved") {
            continue;
          }
          await this.finishClose(command);
          return;
        }
        case "later_turn":
          await this.askForDecisionAgain(id, mark.lastTurnId ?? afterTurnId ?? null, afterTurnId);
          return;
      }
    }
    // Not decided: the command comes back, and the session is only closed or kept by a decision.
    throw new Error(`the close of session ${id} found the session changing ${CLOSE_ROUNDS} times`);
  }

  /** The log line and the metric of a close that is put off, with why. */
  private closePutOff(
    id: string,
    reason: "turn_running" | "prompt_queued",
    extra: Record<string, unknown>,
  ): void {
    this.metrics.count("AutoCloseDeferred", 1, { reason });
    this.logger.info(
      reason === "prompt_queued" ? "auto_close_deferred_queue" : "auto_close_deferred_turn",
      { sessionId: id, reason, ...extra },
    );
  }

  /**
   * A later turn has run and ended since the close was decided: ask the GitHub consumer for the
   * decision again, for the session's last turn, with the message that the end of a post-merge
   * turn sends (a harvest with `autoClose`), which also names the turn the close was decided after
   * (`sinceTurnId`). Its harvest reads every turn since, so a pull request that any of them opened
   * is linked before the decision, whether or not that turn's own harvest has run yet. Without a GitHub queue nothing can decide and the session stays.
   */
  private async askForDecisionAgain(
    id: string,
    turnId: string | null,
    decidedAfter: string | undefined,
  ): Promise<void> {
    this.metrics.count("AutoCloseDecidedAgain", 1, { reason: "later_turn" });
    this.logger.info("auto_close_decided_again", {
      sessionId: id,
      reason: "later_turn",
      decidedAfter: decidedAfter ?? null,
      lastTurnId: turnId,
    });
    if (turnId === null || !(await this.settler.askForDecision(id, turnId, decidedAfter))) {
      this.logger.warn("auto_close_not_asked_again", { sessionId: id, lastTurnId: turnId });
    }
  }

  /**
   * The close is carried out: the mark is there (written by this close or found), so it is a
   * delete like any other. A prompt that slipped in fails with `session_deleted`, the Kiro session
   * is deleted and the record closed, and the pending wakes are dropped with the reason
   * `auto_closed` (DL-16: only here, where the close is carried out, and not where it was decided).
   */
  private async finishClose(command: Extract<Command, { kind: "delete" }>): Promise<void> {
    await this.failQueuedPromptsForDelete(command.sessionId, command.source);
    await this.markDeleted(command.sessionId, "webhook");
  }

  /* ------------------------ a late finish after a delete ------------------------ */

  /** Whether the session's record says it is deleted (a fresh, consistent read). */
  private async isDeleted(id: string): Promise<boolean> {
    const item = await this.repo.getSession(id);
    return item !== null && isLockedStatus(item.status);
  }

  /** Forget a session's runtime: nothing in this container may act on it any more. */
  private forget(id: string, kiroSessionId: string | null): void {
    this.runtimes.delete(id);
    if (kiroSessionId) {
      this.kiroToLocal.delete(kiroSessionId);
    }
  }

  /**
   * End a turn that was running when its session was deleted: failed, with `reason`, and a
   * `turn.failed` event, unless it ended before (the first ending stands, and then nothing is
   * written, except the event of an ending by this delete whose event is missing from the log). A turn whose prompt owns the end ({@link endedByItsPrompt}: the prompt failed, and its
   * `turn.failed` is in the log) gets its row ended and no event, whether its row is there or not:
   * the prompt's event is the turn's one end. That is asked before the row is ended, so that a read
   * that fails throws while the row still says `running` and the redelivery asks again; asked after,
   * a redelivery would find the row ended and write nothing, and the turn would have no end when
   * the prompt's event is missing.
   */
  private async endTurnOfDeleted(
    rt: SessionRuntime,
    turnId: string,
    reason: "session_deleted" | "session_deleted_externally",
  ): Promise<void> {
    // No catch: a write that fails here fails the command, which is delivered again, and the turn
    // row, not this call, says whether the turn still has to end.
    if (await this.endedByItsPrompt(rt.id, turnId, reason)) {
      await this.repo.finishTurn(rt.id, turnId, { status: "failed", stopReason: reason });
      return;
    }
    const ended = await this.repo.finishTurn(rt.id, turnId, {
      status: "failed",
      stopReason: reason,
    });
    if (ended === "already_ended") {
      // Ended by an earlier attempt of this delete whose event never got written (the write failed
      // after the row was ended): the session stays readable while the delete is tried again, and a
      // client that polls the events waits for this end. Write it when the log has none, once.
      const row = await this.repo.getTurn(rt.id, turnId);
      if (
        row?.status !== "failed" ||
        row.stopReason !== reason ||
        (await this.endedInLog(rt.id, turnId, 0))
      ) {
        return;
      }
    } else if (ended === "missing" && (await this.endedInLog(rt.id, turnId, 0))) {
      // A turn with no row has no record of its end but the log, and every path that finds the
      // session deleted comes here: a delete delivered twice, a late worker, a worker that ends an
      // unsent turn (q9q48kas, closed). The event is written once.
      return;
    }
    await this.cloud.writeEvent(
      rt,
      {
        type: "turn.failed",
        sessionId: rt.id,
        turnId,
        replay: false,
        rawType: reason,
        failureReason: "error",
        payload: { source: "kas-engine", reason },
      },
      this.now(),
    );
  }

  /**
   * Whether the event log holds an event that ends the turn: a `turn.failed` under its id that is
   * not a refused command (a refused cancel writes `operation_rejected` under the id of the turn
   * that runs, and ends nothing), or a `turn.completed`. It is the condition of `endsTurn` in
   * packages/mcp/src/events.ts, written here because that function is private to the MCP package
   * and the bridge does not depend on it. Reads the log after `afterSeq`.
   */
  private async endedInLog(id: string, turnId: string, afterSeq: number): Promise<boolean> {
    return (await this.allEventsAfter(id, afterSeq)).some(
      (e) =>
        e.turnId === turnId &&
        (e.type === "turn.completed" ||
          (e.type === "turn.failed" && e.rawType !== "operation_rejected")),
    );
  }

  /**
   * A turn whose prompt is on the queue and never started, in a marked session or in one closed
   * because Kiro no longer has it (q9q48kas, closed): its row is there (the prompt was failed
   * between the write of the turn and the call that marks it started, or the worker died there) or
   * not (the answer of the write of the turn's start was lost, the mark landed, and the write sent
   * again was refused as `deleting`; or the worker died between the two writes). The prompt's own
   * end writes the one `turn.failed` of that turn, so the turn does not write a second one; a
   * prompt still open is failed here first. True when the prompt owns the end: it has failed, and
   * its `turn.failed` is in the event log. Only a `turn.failed` says so: a `turn.completed` is the
   * turn's own end, not its prompt's, so it never makes the row say that the prompt owned it. A
   * prompt whose
   * event could not be written (the queue swallows that, or the API died between the two) leaves
   * the turn without an end, so it is false then and the turn writes its own. What is left: a
   * caller that has written the prompt's status and not yet its event when this looks, and then
   * writes it, gives the turn two ends (issue cbqytesc).
   */
  private async endedByItsPrompt(
    id: string,
    turnId: string,
    reason: "session_deleted" | "session_deleted_externally",
  ): Promise<boolean> {
    const prompt = await this.repo.getQueuedPrompt(id, turnId);
    if (!prompt || prompt.status === "started") {
      return false;
    }
    // Nothing is written when it had failed already: the event of that failure stands, if it exists.
    await failQueuedPrompt(this.queueDeps, id, turnId, { reason, source: "bridge" });
    return (await this.allEventsAfter(id, 0)).some(
      (e) => e.turnId === turnId && e.type === "turn.failed" && e.rawType !== "operation_rejected",
    );
  }

  /**
   * End the turn a deleted session's row says the delete interrupted (`deletedTurnId`), when the
   * session is deleted. Every path that finds a session deleted calls it, so a delete that died
   * between its two writes, or whose second write failed, is finished by the next delivery, the
   * next catch-up round or the late worker. The reason comes from the row: `external` or not.
   */
  private async endInterruptedTurn(
    rt: SessionRuntime,
    item: SessionMetaItem | null,
  ): Promise<void> {
    if (item && isLockedStatus(item.status) && item.deletedTurnId) {
      await this.endTurnOfDeleted(
        rt,
        item.deletedTurnId,
        item.deletedReason === "external" ? "session_deleted_externally" : "session_deleted",
      );
    }
  }

  /** Best effort: delete a Kiro session that no record of kiro-remote will ever name. Twice is harmless. */
  private async deleteOrphanRemote(engine: KasEngine, id: string, kiroSessionId: string) {
    try {
      await engine.deleteRemote(kiroSessionId);
      this.logger.info("orphan_kiro_session_deleted", { sessionId: id, kiroSessionId });
    } catch (err) {
      this.logger.warn("delete_session_engine_failed", {
        sessionId: id,
        kiroSessionId,
        error: String(err),
      });
    }
  }

  /**
   * A worker found its session deleted when it came to finish: a turn it followed, a catch-up
   * round, a launch. It stops here and writes nothing that says the turn failed or completed. The
   * turn's first ending stands: a delete ends the turn it finds running, and when it did not see
   * this one (a turn that had not begun, or that began as the delete landed), it is ended here, so
   * that no turn row reads `running` for ever. One info line, ids only; the runtime is forgotten as
   * after a delete.
   */
  private async finishedAfterDelete(
    rt: SessionRuntime,
    turnId: string | null,
    opts: { started?: boolean } = {},
  ): Promise<void> {
    this.logger.info("turn_finished_after_delete", { sessionId: rt.id, turnId });
    this.cloud.learnDeleted(rt);
    this.forget(rt.id, rt.kiroSessionId);
    const item = await this.repo.getSession(rt.id);
    if (turnId && opts.started !== false) {
      await this.endTurnOfDeleted(
        rt,
        turnId,
        item?.deletedReason === "external" ? "session_deleted_externally" : "session_deleted",
      );
    }
    await this.endInterruptedTurn(rt, item);
  }

  /**
   * One of the three reads of DL-7, before `session/new`, before `session/load` and right before the
   * prompt: whether the session carries the delete mark. A read that fails counts as "no mark", is
   * logged (`mark_read_failed`, with where it was) and lets the work go on (DL-26): the race of a
   * followed turn looks again 2 seconds later, and a launch's write of the Kiro id is refused for the
   * mark by the repository. Stopping on a failed read would leave a turn recorded as running that
   * never reached Kiro.
   */
  private async markedBefore(
    rt: SessionRuntime,
    turnId: string,
    step: "session_new" | "session_load" | "prompt",
  ): Promise<boolean> {
    const at = await this.readMark(rt.id, (err) =>
      this.logger.warn("mark_read_failed", {
        sessionId: rt.id,
        turnId,
        step,
        error: String(err),
      }),
    );
    return at !== null;
  }

  /**
   * A launch's write of the first turn was refused because a delete was accepted while `session/new`
   * ran (`deleting`), and the Kiro session it made is named nowhere. Store its id alone (no status,
   * no turn: the refused write carried both) so that the delete command behind this one finds it and
   * deletes it. When that write fails, or answers `deleted` (the delete has closed the record
   * already, and had no id to delete) or `missing`, nothing will ever name that Kiro session, and it
   * is deleted here, as for a launch that finds its session deleted. No turn starts either way.
   */
  private async keepKiroSessionForDelete(
    rt: SessionRuntime,
    engine: KasEngine,
    turnId: string,
    kiroSessionId: string,
  ): Promise<void> {
    let stored = false;
    let answer = "failed";
    try {
      answer = (await this.repo.patchSession(rt.id, { kiroSessionId })).result;
      stored = answer === "written";
    } catch (err) {
      this.logger.warn("launch_kiro_id_write_failed", {
        sessionId: rt.id,
        kiroSessionId,
        error: String(err),
      });
    }
    if (stored) {
      this.logger.info("launch_kiro_id_kept_for_delete", { sessionId: rt.id, kiroSessionId });
    } else {
      this.logger.info("launch_kiro_id_not_stored", { sessionId: rt.id, kiroSessionId, answer });
      await this.deleteOrphanRemote(engine, rt.id, kiroSessionId);
    }
    await this.stopForDeleting(rt, turnId, undefined, "session_new_write");
  }

  /**
   * A turn did not start because a delete was accepted for the session: the repository refused the
   * write that starts it (`turn_write`), or a read of the mark found it before `session/new`,
   * before `session/load` or right before the prompt (`session_new`, `session_load`, `prompt`; the
   * `session_new_write` step is a launch whose id was kept, {@link keepKiroSessionForDelete}).
   * Nothing is closed or failed here: the delete command is on its way and does that (it fails the
   * queued prompts, ends the turn the row names, drops the pending wakes, deletes the Kiro session
   * and closes the record). What is left to do is to leave nothing behind that the delete would not
   * find: the runtime is forgotten (the delete reads the row afresh), and a wake's inbox items,
   * claimed for this turn, go back to pending, where the delete drops them. No drain is asked for.
   *
   * What each step leaves for the delete (docs/design/delete-during-a-turn.md, sections 5.3, 5.6):
   * at `session_new` and `session_new_write` the session has no turn row and stays `provisioning`
   * (with the Kiro id at the second), and the launch's prompt is still on the queue as `delivered`;
   * at `turn_write` the same for a follow-up, with the session as it was; at `session_load` and
   * `prompt` the turn row is `running`, the queue entry `started` and the session `running` with its
   * `activeTurnId`, so the delete ends that turn once as failed with `session_deleted`.
   */
  private async stopForDeleting(
    rt: SessionRuntime,
    turnId: string,
    trigger?: TurnTrigger,
    at:
      | "turn_write"
      | "session_new"
      | "session_new_write"
      | "session_load"
      | "prompt"
      | "prompt_start"
      | "turn_not_sent"
      | "turn_recorded" = "turn_write",
  ): Promise<void> {
    this.logger.info("turn_not_started_session_deleting", { sessionId: rt.id, turnId, at });
    this.forget(rt.id, rt.kiroSessionId);
    if (trigger?.inboxIds && trigger.inboxIds.length > 0) {
      if (at === "turn_write") {
        // No turn row exists: an error fails the command, and its redelivery puts the items back.
        await this.repo.releaseInbox(rt.id, trigger.inboxIds, turnId);
        return;
      }
      // The turn is stored (a row, `running`). An error here must not reach the caller: at the
      // load it would end the turn through failTurn as `turn_failed`, and at the prompt it would
      // fail the message and hold the delete behind it for the queue's 15 minutes (design 5.2).
      // The items stay `delivered`: their turn is recorded and the delete command ends it as failed
      // with `session_deleted` (design 5.6).
      try {
        await this.repo.releaseInbox(rt.id, trigger.inboxIds, turnId);
      } catch (err) {
        this.logger.warn("wake_release_failed", {
          sessionId: rt.id,
          turnId,
          step: at,
          error: String(err),
        });
      }
    }
  }

  /** {@link TurnSettler.settled}, and the late finish when the session turns out deleted. */
  private async settle(
    rt: SessionRuntime,
    args: Parameters<TurnSettler["settled"]>[0],
  ): Promise<void> {
    if ((await this.settler.settled(args)) === "session_deleted") {
      await this.finishedAfterDelete(rt, args.turnId, { started: false });
    }
  }

  /* ------------------------- unsupported rejection ------------------------- */

  /**
   * Persist a client-visible rejection for an unsupported operation (a mid-turn steer or cancel,
   * or adopt), under the turn it was about. A no-op when the runtime is gone.
   */
  private async recordUnsupportedRejection(
    command: Command,
    operation: string,
    reason: string,
  ): Promise<void> {
    const rt = this.runtimes.get(command.sessionId);
    if (!rt) {
      return;
    }
    const turnId = command.kind === "prompt" ? command.turnId : rt.activeTurnId;
    await this.cloud.recordUnsupportedRejection(rt, operation, reason, turnId);
  }

  /** What the queue functions of core need. */
  private get queueDeps() {
    return { repo: this.repo, now: this.now };
  }

  /** Test seam: the per-session runtime, if any. */
  runtime(id: string): SessionRuntime | undefined {
    return this.runtimes.get(id);
  }
}

/* ----------------------------- handler export ----------------------------- */

/**
 * The Lambda handler entry. The consumer is built ONCE per container (lazily,
 * on the first invocation) so the runtime map survives
 * across warm invocations. The command queue's event-source mapping invokes
 * this handler, with ReportBatchItemFailures.
 */
let consumerPromise: Promise<LambdaConsumer> | null = null;

function getConsumer(): Promise<LambdaConsumer> {
  if (!consumerPromise) {
    consumerPromise = LambdaConsumer.create({ config: consumerConfigFromEnv() });
  }
  return consumerPromise;
}

/** Build an SQS handler that hands the Lambda context's remaining time to the consumer. */
export function createHandler(consumer: () => Promise<LambdaConsumer>): SQSHandler {
  return async (event, context) =>
    (await consumer()).handleEvent(
      event,
      context ? { remainingTimeMs: () => context.getRemainingTimeInMillis() } : {},
    );
}

export const handler: SQSHandler = createHandler(getConsumer);
