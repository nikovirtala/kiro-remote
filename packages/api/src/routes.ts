/**
 * The /v1 route handlers. Each is a thin adapter over the core service
 * (writes) or the repository (reads): authenticate() has already run in the
 * router and produced the {@link Principal}; here we validate the body/query
 * with the core zod schema, gate on capabilities where required, call the core
 * function, and format the response. Every error bubbles to the router which
 * renders it as problem+json.
 *
 * Contract invariants enforced here:
 *   - writes enqueue a command (via the service) and return 202,
 *   - reads derive only from DynamoDB rows,
 *   - a route whose required extension is not advertised returns 501,
 *   - a POST without Idempotency-Key is 400 and replays return the stored body.
 */

import {
  ActivityQuerySchema,
  AdoptSessionSchema,
  AnswerPermissionSchema,
  adoptSession,
  answerPermission,
  ConfigPatchSchema,
  CreateTurnSchema,
  cancelTurn,
  deleteSession,
  capabilities as deriveCapabilities,
  EventsQuerySchema,
  FeedQuerySchema,
  getServerInfo,
  hasExtensionMethod,
  type IdempotentRun,
  LaunchSessionSchema,
  LinkPullRequestSchema,
  ListSessionsQuerySchema,
  launchSession,
  linkPullRequest,
  listFeedEvents,
  listUnmatchedDeliveries,
  type Principal,
  queuedPromptTurnStatus,
  readActivity,
  readEvents,
  SessionNotFoundError,
  sendPrompt,
  setConfig,
  stopWaitingForPullRequest,
  getSession as svcGetSession,
  getSessionState as svcGetSessionState,
  getWaitState as svcGetWaitState,
  listSessions as svcListSessions,
  turnOfDeletedSession,
  UnmatchedQuerySchema,
  unlinkPullRequest,
  WaitForPullRequestSchema,
  WaitStateQuerySchema,
  waitForPullRequest,
} from "@nikovirtala/kiro-remote-core";
import type { ApiContext } from "./context.ts";
import {
  acceptedResponse,
  type HttpRequest,
  type HttpResponse,
  jsonResponse,
  noContentResponse,
} from "./http.ts";
import {
  fingerprintRestRequest,
  type IdempotencyOptions,
  optionalIdempotencyKey,
  requireIdempotencyKey,
  withIdempotency,
} from "./idempotency.ts";
import { CapabilityUnavailableError, PROBLEM_TYPE_BASE, UnprocessableError } from "./problem.ts";

/** What {@link withIdempotency} needs from the context: the service's id source and sleep. */
function idempotencyOptions(ctx: ApiContext, ids = 0): IdempotencyOptions {
  return {
    ids,
    ...(ctx.service.newId ? { newId: ctx.service.newId } : {}),
    ...(ctx.service.sleep ? { sleep: ctx.service.sleep } : {}),
  };
}

/* -------------------------------------------------------------------------- */
/* Capability gating                                                          */
/* -------------------------------------------------------------------------- */

/**
 * Assert the running agent advertises `method`, else 501 capability-unavailable.
 * Gated on capabilities() (CONFIG#CAPS), never on a CLI version.
 */
async function requireCapability(ctx: ApiContext, method: string): Promise<void> {
  const caps = await ctx.capabilities();
  if (!hasExtensionMethod(caps, method)) {
    throw new CapabilityUnavailableError(method);
  }
}

/* -------------------------------------------------------------------------- */
/* Reads                                                                      */
/* -------------------------------------------------------------------------- */

export async function getCapabilities(
  ctx: ApiContext,
  _req: HttpRequest,
  _principal: Principal,
): Promise<HttpResponse> {
  const caps = await ctx.repo.getCaps();
  const normalized = caps ? deriveCapabilities(caps.initializeResult) : null;
  const cliVersion = await ctx.kiroCliVersion();
  const { items } = await ctx.service.repo.listSessionsByUser(_principal.sub, { limit: 100 });
  const activeSessionCount = items.filter((s) =>
    ["provisioning", "running", "idle", "awaiting_permission"].includes(s.status),
  ).length;

  return jsonResponse(200, {
    capabilities: normalized ?? {
      extensionMethods: [],
      sessionSources: [],
      listScopes: [],
      executionTargets: [],
      configOptions: [],
      modes: [],
      models: [],
      replayMarking: false,
    },
    kiroCliVersion: cliVersion,
    activeSessionCount,
    // Owned by the server, not published by the bridge: separate from CONFIG#CAPS.
    server: getServerInfo(ctx.service),
  });
}

export async function listModels(ctx: ApiContext): Promise<HttpResponse> {
  const models = await ctx.repo.getModels();
  return jsonResponse(200, {
    models: models?.models ?? [],
    source: models?.source ?? null,
  });
}

export async function listSessions(
  ctx: ApiContext,
  req: HttpRequest,
  principal: Principal,
): Promise<HttpResponse> {
  const query = ListSessionsQuerySchema.parse(req.query);
  const result = await svcListSessions(ctx.service, principal, {
    limit: query.limit,
    ...(query.cursor ? { cursor: query.cursor } : {}),
    ...(query.status ? { status: query.status } : {}),
  });
  return jsonResponse(200, result);
}

export async function getSession(
  ctx: ApiContext,
  req: HttpRequest,
  principal: Principal,
): Promise<HttpResponse> {
  const view = await svcGetSession(ctx.service, principal, req.params.id);
  return jsonResponse(200, view);
}

/** GET /v1/sessions/{id}/state: the caller's own session's status, deleted included (404 otherwise). */
export async function getSessionStateRoute(
  ctx: ApiContext,
  req: HttpRequest,
  principal: Principal,
): Promise<HttpResponse> {
  const state = await svcGetSessionState(ctx.service, principal, req.params.id);
  if (!state) {
    // The same 404 as any session the caller cannot see: missing and foreign alike.
    throw new SessionNotFoundError(req.params.id);
  }
  return jsonResponse(200, state);
}

/** A deleted session's turn is read for its state only: the prompt is left out, as the session is gone. */
function forOwner<T extends { prompt?: string }>(view: T, deleted: boolean): Omit<T, "prompt"> | T {
  if (!deleted) {
    return view;
  }
  const { prompt: _prompt, ...rest } = view;
  return rest;
}

export async function getTurn(
  ctx: ApiContext,
  req: HttpRequest,
  principal: Principal,
): Promise<HttpResponse> {
  // Ownership is enforced by reading the session first (hides existence on 404). A deleted session
  // is read too: its owner's task still asks what became of the turn (the same as `/state`).
  const session = await svcGetSessionState(ctx.service, principal, req.params.id);
  if (!session) {
    throw new SessionNotFoundError(req.params.id);
  }
  const deleted = session.status === "deleted";
  const turn = await ctx.repo.getTurn(req.params.id, req.params.turnId);
  if (!turn) {
    // A prompt that waits on the session's queue (or failed there) has no turn yet.
    const queued = await ctx.repo.getQueuedPrompt(req.params.id, req.params.turnId);
    if (queued) {
      const view = {
        id: queued.id,
        sessionId: queued.sessionId,
        status: queuedPromptTurnStatus(queued),
        // For a prompt that failed in the queue, why (session_deleted, session_failed, not_sent).
        stopReason: queued.failReason,
        startedAt: null,
        endedAt: queued.failedAt,
        metering: null,
        trigger: { source: "user", deliveryIds: [] },
        sentAs: queued.sentAs ?? "queue",
        prompt: deleted ? "" : await ctx.repo.queuedPromptText(queued),
      };
      return jsonResponse(
        200,
        forOwner(turnOfDeletedSession(view, "queue", queued.status, deleted), deleted),
      );
    }
    return jsonResponse(404, {
      type: `${PROBLEM_TYPE_BASE}/turn-not-found`,
      title: "Turn Not Found",
      status: 404,
    });
  }
  const view = {
    id: turn.id,
    sessionId: turn.sessionId,
    status: turn.status,
    stopReason: turn.stopReason,
    startedAt: turn.startedAt,
    endedAt: turn.endedAt,
    metering: turn.metering,
    trigger: turn.trigger
      ? { source: turn.trigger.source, deliveryIds: turn.trigger.deliveryIds }
      : { source: "user", deliveryIds: [] },
    // The session owner can see what a turn ran with, including what a GitHub
    // wake told the agent (which text was quoted, and which was withheld).
    prompt: typeof turn.prompt === "string" ? turn.prompt : "",
  };
  return jsonResponse(
    200,
    forOwner(turnOfDeletedSession(view, "turn", undefined, deleted), deleted),
  );
}

export async function getEvents(
  ctx: ApiContext,
  req: HttpRequest,
  principal: Principal,
): Promise<HttpResponse> {
  const query = EventsQuerySchema.parse(normalizeEventsQuery(req.query));
  // Long-polls up to query.wait seconds; turnStatus comes from the session row
  // so a long-poller knows when to stop.
  const page = await readEvents(ctx.service, principal, req.params.id, query);
  return jsonResponse(200, page);
}

/**
 * GET /v1/sessions/{id}/activity?after=&turns=: what the session view shows of a session (rows,
 * turns, queue, status, cursor), in one bounded read. Unlike the other session routes it answers
 * for the caller's own deleted session, which the view must show as deleted; a missing session and
 * another user's are the same 404.
 */
export async function getActivityRoute(
  ctx: ApiContext,
  req: HttpRequest,
  principal: Principal,
): Promise<HttpResponse> {
  const query = ActivityQuerySchema.parse(normalizeActivityQuery(req.query));
  const answer = await readActivity(ctx.service, principal, req.params.id, {
    ...(query.after !== undefined ? { after: query.after } : {}),
    ...(query.turns ? { turns: query.turns } : {}),
  });
  return jsonResponse(200, answer);
}

export async function listPermissions(
  ctx: ApiContext,
  req: HttpRequest,
  principal: Principal,
): Promise<HttpResponse> {
  await svcGetSession(ctx.service, principal, req.params.id);
  const status = req.query.status === "pending" ? "pending" : undefined;
  const perms = await ctx.repo.queryPermissions(req.params.id, status ? { status } : {});
  return jsonResponse(200, {
    permissions: perms.map((p) => ({
      requestId: p.requestId,
      toolCallId: p.toolCallId,
      toolCall: p.toolCall,
      options: p.options,
      consent: p.consent,
      status: p.status,
      answer: p.answer,
    })),
  });
}

/* -------------------------------------------------------------------------- */
/* Writes                                                                     */
/* -------------------------------------------------------------------------- */

export async function postLaunchSession(
  ctx: ApiContext,
  req: HttpRequest,
  principal: Principal,
): Promise<HttpResponse> {
  const key = requireIdempotencyKey(req);
  const body = LaunchSessionSchema.parse(parseJsonBody(req));
  return withIdempotency(
    ctx.repo,
    principal.sub,
    key,
    fingerprintRestRequest(req, body),
    async (run) => {
      const view = await launchSession(ctx.service, principal, body, run);
      // Launch enqueues a turn as part of its command; expose the launch path.
      ctx.obs.sessionLaunched("launch");
      ctx.obs.info("session launched", { sessionId: view.id });
      return acceptedResponse({ sessionId: view.id, turnId: view.firstTurnId });
    },
    idempotencyOptions(ctx, 3),
  );
}

export async function postAdoptSession(
  ctx: ApiContext,
  req: HttpRequest,
  principal: Principal,
): Promise<HttpResponse> {
  const key = requireIdempotencyKey(req);
  const body = AdoptSessionSchema.parse(parseJsonBody(req));
  return withIdempotency(
    ctx.repo,
    principal.sub,
    key,
    fingerprintRestRequest(req, body),
    async (run) => {
      const view = await adoptSession(ctx.service, principal, body, run);
      ctx.obs.sessionLaunched("adopt");
      ctx.obs.info("session adopted", { sessionId: view.id });
      return acceptedResponse(view);
    },
    idempotencyOptions(ctx, 2),
  );
}

export async function deleteSessionRoute(
  ctx: ApiContext,
  req: HttpRequest,
  principal: Principal,
): Promise<HttpResponse> {
  const key = requireIdempotencyKey(req);
  return withIdempotency(
    ctx.repo,
    principal.sub,
    key,
    fingerprintRestRequest(req),
    async (run) => {
      await deleteSession(ctx.service, principal, req.params.id, { source: "rest", run });
      return acceptedResponse({ sessionId: req.params.id, status: "deleting" });
    },
    idempotencyOptions(ctx, 1),
  );
}

export async function postTurn(
  ctx: ApiContext,
  req: HttpRequest,
  principal: Principal,
): Promise<HttpResponse> {
  const key = requireIdempotencyKey(req);
  const body = CreateTurnSchema.parse(parseJsonBody(req));
  return withIdempotency(
    ctx.repo,
    principal.sub,
    key,
    fingerprintRestRequest(req, body),
    async (run) => {
      const turn = await sendPrompt(
        ctx.service,
        principal,
        req.params.id,
        { prompt: body.prompt, whenBusy: body.whenBusy },
        { source: "rest", run },
      );
      return acceptedResponse(turn);
    },
    idempotencyOptions(ctx, 2),
  );
}

export async function postCancel(
  ctx: ApiContext,
  req: HttpRequest,
  principal: Principal,
): Promise<HttpResponse> {
  const key = requireIdempotencyKey(req);
  return withIdempotency(
    ctx.repo,
    principal.sub,
    key,
    fingerprintRestRequest(req),
    async (run) => {
      await cancelTurn(ctx.service, principal, req.params.id, run);
      return acceptedResponse({ sessionId: req.params.id, status: "cancelling" });
    },
    idempotencyOptions(ctx, 1),
  );
}

export async function postAnswerPermission(
  ctx: ApiContext,
  req: HttpRequest,
  principal: Principal,
): Promise<HttpResponse> {
  const key = requireIdempotencyKey(req);
  const body = AnswerPermissionSchema.parse(parseJsonBody(req));
  return withIdempotency(
    ctx.repo,
    principal.sub,
    key,
    fingerprintRestRequest(req, body),
    async (run) => {
      try {
        await answerPermission(
          ctx.service,
          principal,
          req.params.id,
          req.params.requestId,
          body,
          run,
        );
      } catch (err) {
        // A non-offered optionId is a 422, not a generic 409.
        if (
          err instanceof Error &&
          err.name === "InvalidStateError" &&
          err.message.includes("optionId not offered")
        ) {
          throw new UnprocessableError(err.message, "option-not-offered");
        }
        throw err;
      }
      return acceptedResponse({ requestId: req.params.requestId, status: "answered" });
    },
    idempotencyOptions(ctx, 1),
  );
}

export async function patchConfig(
  ctx: ApiContext,
  req: HttpRequest,
  principal: Principal,
): Promise<HttpResponse> {
  // model/effort are config options; mode is a mode change. Gate the config
  // option path on the advertised extension method.
  const body = ConfigPatchSchema.parse(parseJsonBody(req));
  if (body.model !== undefined || body.effort !== undefined) {
    await requireCapability(ctx, "_kiro/setConfigOption");
  }
  const apply = async (run?: IdempotentRun): Promise<HttpResponse> => {
    await setConfig(ctx.service, principal, req.params.id, body, run);
    return acceptedResponse({ sessionId: req.params.id, status: "configuring" });
  };
  // The key is optional here: PATCH never required one, so clients without it
  // behave as before.
  const key = optionalIdempotencyKey(req);
  return key === undefined
    ? apply()
    : withIdempotency(
        ctx.repo,
        principal.sub,
        key,
        fingerprintRestRequest(req, body),
        apply,
        idempotencyOptions(ctx, 1),
      );
}

/** POST /v1/sessions/{id}/links */
export async function postLink(
  ctx: ApiContext,
  req: HttpRequest,
  principal: Principal,
): Promise<HttpResponse> {
  const key = requireIdempotencyKey(req);
  const body = LinkPullRequestSchema.parse(parseJsonBody(req));
  return withIdempotency(
    ctx.repo,
    principal.sub,
    key,
    fingerprintRestRequest(req, body),
    async (run) => {
      const { link, created } = await linkPullRequest(
        ctx.service,
        principal,
        req.params.id,
        body.pr,
        "rest",
        run,
      );
      if (created) {
        ctx.obs.linkCreated("manual");
      }
      return jsonResponse(created ? 201 : 200, link);
    },
    idempotencyOptions(ctx),
  );
}

/** DELETE /v1/sessions/{id}/links/{owner}/{repo}/{n} */
export async function deleteLink(
  ctx: ApiContext,
  req: HttpRequest,
  principal: Principal,
): Promise<HttpResponse> {
  const { owner, repo, n } = req.params;
  const apply = async (run?: IdempotentRun): Promise<HttpResponse> => {
    await unlinkPullRequest(
      ctx.service,
      principal,
      req.params.id,
      `${owner}/${repo}#${n}`,
      "rest",
      run,
    );
    return noContentResponse();
  };
  // Optional key, as for PATCH config: DELETE of a link never required one.
  const key = optionalIdempotencyKey(req);
  return key === undefined
    ? apply()
    : withIdempotency(
        ctx.repo,
        principal.sub,
        key,
        fingerprintRestRequest(req),
        apply,
        idempotencyOptions(ctx),
      );
}

/** POST /v1/sessions/{id}/waits */
export async function postWait(
  ctx: ApiContext,
  req: HttpRequest,
  principal: Principal,
): Promise<HttpResponse> {
  const key = requireIdempotencyKey(req);
  const body = WaitForPullRequestSchema.parse(parseJsonBody(req));
  return withIdempotency(
    ctx.repo,
    principal.sub,
    key,
    fingerprintRestRequest(req, body),
    async (run) => {
      const { wait, created } = await waitForPullRequest(
        ctx.service,
        principal,
        req.params.id,
        body.pr,
        "rest",
        run,
      );
      return jsonResponse(created ? 201 : 200, wait);
    },
    idempotencyOptions(ctx),
  );
}

/** DELETE /v1/sessions/{id}/waits/{owner}/{repo}/{n} */
export async function deleteWait(
  ctx: ApiContext,
  req: HttpRequest,
  principal: Principal,
): Promise<HttpResponse> {
  const { owner, repo, n } = req.params;
  const apply = async (run?: IdempotentRun): Promise<HttpResponse> => {
    await stopWaitingForPullRequest(
      ctx.service,
      principal,
      req.params.id,
      `${owner}/${repo}#${n}`,
      "rest",
      run,
    );
    return noContentResponse();
  };
  const key = optionalIdempotencyKey(req);
  return key === undefined
    ? apply()
    : withIdempotency(
        ctx.repo,
        principal.sub,
        key,
        fingerprintRestRequest(req),
        apply,
        idempotencyOptions(ctx),
      );
}

/**
 * GET /v1/sessions/{id}/waits/{owner}/{repo}/{n}/state?since=<ISO-8601>: where the caller's
 * session's wait for the PR stands (registered, fired, its wake and the wake's turn), deleted
 * sessions included. 404 for a missing or another user's session alike.
 */
export async function getWaitStateRoute(
  ctx: ApiContext,
  req: HttpRequest,
  principal: Principal,
): Promise<HttpResponse> {
  const { owner, repo, n } = req.params;
  const since = WaitStateQuerySchema.parse(req.query).since;
  const state = await svcGetWaitState(
    ctx.service,
    principal,
    req.params.id,
    `${owner}/${repo}#${n}`,
    since,
  );
  if (!state) {
    throw new SessionNotFoundError(req.params.id);
  }
  return jsonResponse(200, state);
}

/** GET /v1/events */
export async function getFeed(
  ctx: ApiContext,
  req: HttpRequest,
  principal: Principal,
): Promise<HttpResponse> {
  const query = FeedQuerySchema.parse(req.query);
  return jsonResponse(200, await listFeedEvents(ctx.service, principal, query));
}

/** GET /v1/github/unmatched */
export async function getUnmatched(
  ctx: ApiContext,
  req: HttpRequest,
  principal: Principal,
): Promise<HttpResponse> {
  const query = UnmatchedQuerySchema.parse(req.query);
  return jsonResponse(200, await listUnmatchedDeliveries(ctx.service, principal, query));
}

export { noContentResponse };

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function parseJsonBody(req: HttpRequest): unknown {
  if (!req.body || req.body.trim() === "") {
    return {};
  }
  return JSON.parse(req.body);
}

/** API Gateway joins repeated query params with commas; split `types`. */
/** `turns` repeats (API Gateway joins the values with commas) or is one comma-separated list. */
function normalizeActivityQuery(query: Record<string, string>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...query };
  if (typeof query.turns === "string") {
    out.turns = query.turns.split(",").filter(Boolean);
  }
  return out;
}

function normalizeEventsQuery(query: Record<string, string>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...query };
  if (typeof query.types === "string" && query.types.length > 0) {
    out.types = query.types.split(",").filter(Boolean);
  }
  return out;
}
