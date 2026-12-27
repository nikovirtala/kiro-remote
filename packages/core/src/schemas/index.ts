/**
 * Zod schemas: the single source of truth for REST request/response
 * validation, OpenAPI 3.1 component schemas, and MCP tool input schemas.
 *
 * The same zod objects power all three consumers. {@link toOpenApiSchema} and
 * {@link toMcpInputSchema} both call zod's native JSON-Schema emitter, so a
 * parity test can assert the two outputs are byte-for-byte identical for a
 * given zod object.
 */

import { z } from "zod";
import { EVENTS_MAX_WAIT_SECONDS } from "../config.ts";
import { parsePrRef } from "../github/pr-ref.ts";

/* -------------------------------------------------------------------------- */
/* Shared primitives                                                          */
/* -------------------------------------------------------------------------- */

export const RepoRefSchema = z
  .string()
  .regex(/^[^/\s]+\/[^/\s]+$/, "repo must be in owner/name form");

/** Longest Idempotency-Key accepted, over REST and MCP. */
export const IDEMPOTENCY_KEY_MAX_LENGTH = 128;

/**
 * The characters an Idempotency-Key may contain: letters, digits and `. _ ~ : -`
 * (so UUIDs, ULIDs and `step:launch:3` all fit). `#` is excluded because the key
 * is part of the store's partition key (`IDEMP#<sub>#<key>`).
 */
export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._~:-]+$/;

/** The optional `idempotencyKey` input of every state-changing MCP tool. */
export const IdempotencyKeyFieldSchema = z
  .string()
  .min(1)
  .max(IDEMPOTENCY_KEY_MAX_LENGTH)
  .regex(IDEMPOTENCY_KEY_PATTERN, "idempotencyKey may only contain A-Z a-z 0-9 . _ ~ : -")
  .describe(
    "Optional. Reuse the same key when retrying this exact call and it runs at most once in 24 hours; the same key with different input is refused.",
  );

export const SessionModeSchema = z.string().min(1);
export const ModelIdSchema = z.string().min(1);
export const EffortLevelSchema = z.string().min(1);

export const SessionStatusSchema = z.union([
  z.literal("provisioning"),
  z.literal("running"),
  z.literal("idle"),
  z.literal("awaiting_permission"),
  z.literal("failed"),
  z.literal("deleted"),
]);

export const TurnStatusSchema = z.union([
  z.literal("queued"),
  z.literal("running"),
  z.literal("completed"),
  z.literal("failed"),
  z.literal("refused"),
  z.literal("cancelled"),
]);

/* -------------------------------------------------------------------------- */
/* Request bodies / query params                                              */
/* -------------------------------------------------------------------------- */

/** POST /v1/sessions */
export const LaunchSessionSchema = z.object({
  prompt: z.string().min(1),
  repos: z.array(RepoRefSchema).min(1),
  title: z.string().min(1).optional(),
  mode: SessionModeSchema.optional(),
  model: ModelIdSchema.optional(),
  effort: EffortLevelSchema.optional(),
});
export type LaunchSessionInput = z.infer<typeof LaunchSessionSchema>;

/** POST /v1/sessions/{id}/links: `owner/repo#n` or a github.com pull request URL. */
export const LinkPullRequestSchema = z.object({
  pr: z
    .string()
    .min(1)
    .refine(
      (v) => parsePrRef(v) !== null,
      "pr must be owner/repo#number or a GitHub pull request URL",
    ),
});
export type LinkPullRequestInput = z.infer<typeof LinkPullRequestSchema>;

/**
 * POST /v1/sessions/{id}/waits: the pull request to wait for, `owner/repo#n` or a github.com URL.
 * The same shape as a link body; the repo need not be one of the session's repos.
 */
export const WaitForPullRequestSchema = LinkPullRequestSchema;
export type WaitForPullRequestInput = z.infer<typeof WaitForPullRequestSchema>;

/** GET /v1/github/unmatched (query) */
export const UnmatchedQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
export type UnmatchedQuery = z.infer<typeof UnmatchedQuerySchema>;

/** GET /v1/sessions (query) */
export const ListSessionsQuerySchema = z.object({
  status: SessionStatusSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().min(1).optional(),
});
export type ListSessionsQuery = z.infer<typeof ListSessionsQuerySchema>;

/** POST /v1/sessions/adopt */
export const AdoptSessionSchema = z.object({
  kiroSessionId: z.string().min(1),
});
export type AdoptSessionInput = z.infer<typeof AdoptSessionSchema>;

/** POST /v1/sessions/{id}/turns */
export const CreateTurnSchema = z.object({
  prompt: z.string().min(1),
  whenBusy: z.union([z.literal("steer"), z.literal("queue"), z.literal("reject")]).default("steer"),
});
export type CreateTurnInput = z.infer<typeof CreateTurnSchema>;

/** GET /v1/sessions/{id}/events (query) */
export const EventsQuerySchema = z.object({
  after: z.coerce.number().int().min(0).default(0),
  wait: z.coerce.number().int().min(0).max(EVENTS_MAX_WAIT_SECONDS).default(0),
  types: z.array(z.string().min(1)).optional(),
});
export type EventsQuery = z.infer<typeof EventsQuerySchema>;

/** GET /v1/sessions/{id}/activity (query): what the session view reads. */
export const ActivityQuerySchema = z.object({
  after: z.coerce.number().int().min(0).optional(),
  turns: z.array(z.string().min(1)).max(50).optional(),
});
export type ActivityQuery = z.infer<typeof ActivityQuerySchema>;

/** POST /v1/sessions/{id}/permissions/{requestId} */
export const AnswerPermissionSchema = z.object({
  optionId: z.string().min(1),
  consent: z
    .object({
      scope: z.string().min(1),
      resource: z.string().min(1),
      workspaceRoot: z.string().min(1),
    })
    .optional(),
});
export type AnswerPermissionInput = z.infer<typeof AnswerPermissionSchema>;

/** PATCH /v1/sessions/{id}/config */
export const ConfigPatchSchema = z
  .object({
    model: ModelIdSchema.optional(),
    effort: EffortLevelSchema.optional(),
    mode: SessionModeSchema.optional(),
  })
  .refine((v) => v.model !== undefined || v.effort !== undefined || v.mode !== undefined, {
    message: "at least one of model, effort, or mode is required",
  });
export type ConfigPatchInput = z.infer<typeof ConfigPatchSchema>;

/* -------------------------------------------------------------------------- */
/* Response bodies                                                            */
/* -------------------------------------------------------------------------- */

export const LinkSchema = z.object({
  pr: z.string(),
  repo: z.string(),
  number: z.number().int(),
  linkedBy: z.union([z.literal("harvest"), z.literal("trailer"), z.literal("manual")]),
  linkedAt: z.string(),
  prState: z.union([
    z.literal("open"),
    z.literal("closed"),
    z.literal("merged"),
    z.literal("unknown"),
  ]),
  headSha: z.string().nullable(),
});
export type LinkView = z.infer<typeof LinkSchema>;

/** A pull request the session waits for: it is woken once when the PR merges or closes. */
export const WaitSchema = z.object({
  pr: z.string(),
  repo: z.string(),
  number: z.number().int(),
  source: z.union([z.literal("mcp"), z.literal("rest"), z.literal("trailer")]),
  createdAt: z.string(),
});
export type WaitView = z.infer<typeof WaitSchema>;

/**
 * A prompt on the session's queue: one sent with whenBusy "queue", or a "steer" or "reject" prompt
 * (or a launch's first turn) until its turn starts. `queued`: waiting for the turn in front of it.
 * `delivered`: handed to the bridge, its turn is about to start. `started`: its turn exists under
 * `turnId` (follow it on the event log). `failed`: it will not run, `reason` says why
 * (`session_deleted`, `session_deleted_externally`, `session_failed`, `not_sent`, `session_busy`). The prompt's text is never
 * part of it.
 */
export const QueuedPromptSchema = z.object({
  turnId: z.string(),
  status: z.union([
    z.literal("queued"),
    z.literal("delivered"),
    z.literal("started"),
    z.literal("failed"),
  ]),
  queuedAt: z.string(),
  reason: z.string().nullable(),
});
export type QueuedPromptView = z.infer<typeof QueuedPromptSchema>;

export const TurnTriggerSchema = z.object({
  source: z.union([z.literal("user"), z.literal("github")]),
  deliveryIds: z.array(z.string()),
});
export type TurnTriggerView = z.infer<typeof TurnTriggerSchema>;

export const UnmatchedDeliverySchema = z.object({
  deliveryId: z.string(),
  event: z.string(),
  action: z.string().nullable(),
  repo: z.string(),
  number: z.number().int().nullable(),
  sender: z.string().nullable(),
  receivedAt: z.string(),
  url: z.string().nullable(),
});
export type UnmatchedDeliveryView = z.infer<typeof UnmatchedDeliverySchema>;

export const SessionSchema = z.object({
  id: z.string(),
  kiroSessionId: z.string().nullable(),
  title: z.string().nullable(),
  repos: z.array(RepoRefSchema),
  mode: z.string().nullable(),
  model: z.string().nullable(),
  effort: z.string().nullable(),
  status: SessionStatusSchema,
  activeTurnId: z.string().nullable(),
  eventSeq: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
  /**
   * Why a `deleted` session was deleted, when not by its owner. `external`: Kiro said the session no
   * longer exists (it was deleted outside kiro-remote, in the Kiro Web console for instance) and
   * kiro-remote closed its own record. `unconfirmed`: the owner's delete was never confirmed by
   * Kiro (no usable key for the login, or 24 hours of failed attempts), so the session may live on
   * in Kiro: look for it in Kiro Web. Present in a session list for such a session.
   */
  deletedReason: z.enum(["external", "unconfirmed"]).optional(),
  /**
   * Present, and `true`, only while the session is being deleted: a delete was accepted and the
   * session is not `deleted` yet. It goes on telling what the session does (`status`), and it takes
   * no new prompt, link or wait (409, reason `session_deleting`). Left out otherwise, as
   * `deletedReason` is.
   */
  deleting: z.literal(true).optional(),
  /** Linked pull requests. Present on GET /v1/sessions/{id} only. */
  links: z.array(LinkSchema).optional(),
  /** Pull requests the session waits for (present when the session is fetched by id). */
  waits: z.array(WaitSchema).optional(),
  /**
   * Whether to expect the deployment to delete this session after a linked PR merges. True when
   * `GITHUB_AUTO_CLOSE_ON_MERGE` is `after_turn` and at least one linked PR is open or unknown
   * (a manual link is unknown until GitHub reports it). Present when the session is fetched by id.
   * An expectation, not a promise: the server decides after the post-merge turn completes. A PR
   * closed without merging never closes the session; a failed post-merge turn does not; queued
   * prompts defer the close until the queue is empty; a PR still open after the merge (a follow-up
   * PR) keeps the session. Once the session is deleted, reading it answers not found.
   */
  closesOnMerge: z.boolean().optional(),
  /**
   * The session's prompt queue, oldest first: every prompt still to run and the latest that started
   * or failed. Present when the session is fetched by id.
   */
  queue: z.array(QueuedPromptSchema).optional(),
});
export type SessionView = z.infer<typeof SessionSchema>;

export const TurnSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  status: TurnStatusSchema,
  stopReason: z.string().nullable(),
  startedAt: z.string().nullable(),
  endedAt: z.string().nullable(),
  /** Why the turn started. Absent for turns recorded before triggers existed. */
  trigger: TurnTriggerSchema.optional(),
  /**
   * How the prompt was sent, while the turn is read from the session's queue (it has not started):
   * with whenBusy `queue`, `steer` or `reject`, or as a session's first turn (`launch`).
   */
  sentAs: z.enum(["queue", "steer", "reject", "launch"]).optional(),
  /**
   * Whether the turn had ended before its session was deleted. Sent only with `status: "failed"`
   * and `stopReason: "session_deleted"` on a turn that has its own record (a prompt that failed on
   * the queue never ran, and has `sentAs` instead). `true`: the turn ended by itself (it completed)
   * and the record reports it failed because the session is gone. `false`: it had not ended, so
   * the delete ended it while it ran (a turn recorded whose prompt never reached Kiro counts as
   * one that ran). Also sent for a turn record that says `session_deleted` while its session still
   * reads live (the delete landed between two reads): `false`. Absent from a server that predates it: say only that the session was deleted.
   */
  endedBeforeDelete: z.boolean().optional(),
  /**
   * The prompt the turn ran with (GET only): what the user sent, or for a
   * GitHub wake the prompt kiro-remote rendered from the events. Left out once the session is
   * deleted: the route answers for a deleted session so that a task can say what became of the
   * turn, and it does not give the prompt of a session that is gone.
   */
  prompt: z.string().optional(),
});
export type TurnView = z.infer<typeof TurnSchema>;

export const EventSchema = z.object({
  seq: z.number().int(),
  sessionId: z.string(),
  turnId: z.string().nullable(),
  type: z.string(),
  rawType: z.string(),
  replay: z.boolean(),
  ts: z.string(),
  payload: z.unknown(),
});
export type EventView = z.infer<typeof EventSchema>;

/**
 * Registry of the schemas that map to an MCP tool input. The MCP server and
 * the OpenAPI generator both read from this single object so there is one
 * source of truth and the parity test can iterate it.
 */
export const TOOL_INPUT_SCHEMAS = {
  launchSession: LaunchSessionSchema,
  listSessions: ListSessionsQuerySchema,
  adoptSession: AdoptSessionSchema,
  createTurn: CreateTurnSchema,
  getEvents: EventsQuerySchema,
  answerPermission: AnswerPermissionSchema,
  setConfig: ConfigPatchSchema,
} as const;

export type ToolName = keyof typeof TOOL_INPUT_SCHEMAS;

export { z };
