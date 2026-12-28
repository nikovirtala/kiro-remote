/**
 * GET /openapi.json: an OpenAPI 3.1 document generated from the SAME core zod
 * objects that validate requests and that drive the MCP tool input schemas.
 *
 * Security: a single OAuth 2.1 `authorizationCode` scheme whose endpoints are
 * the facade's. Each operation declares the scope(s) it needs, derived from
 * authorize()'s action->scope mapping via {@link requiredScope} so the document
 * can NEVER drift from the enforced authorization (a test asserts this parity).
 */

import { type FacadeConfig, facadeEndpoints } from "@nikovirtala/kiro-remote-auth";
import {
  type Action,
  AdoptSessionSchema,
  AnswerPermissionSchema,
  ConfigPatchSchema,
  CreateTurnSchema,
  EventSchema,
  EventsQuerySchema,
  FeedPageSchema,
  FeedQuerySchema,
  IDEMPOTENCY_KEY_MAX_LENGTH,
  IDEMPOTENCY_KEY_PATTERN,
  type JsonSchema,
  LaunchSessionSchema,
  LinkPullRequestSchema,
  LinkSchema,
  ListSessionsQuerySchema,
  requiredScope,
  SessionSchema,
  TurnSchema,
  toOpenApiSchema,
  UnmatchedDeliverySchema,
  UnmatchedQuerySchema,
  WaitForPullRequestSchema,
  WaitSchema,
  WaitStateQuerySchema,
} from "@nikovirtala/kiro-remote-core";

/** The resource-server scope identifier prefix advertised in the scheme. */
function scopedName(resourceIdentifier: string, scope: string): string {
  return `${resourceIdentifier}/${scope}`;
}

/** Build the per-operation security requirement for an action. */
function securityFor(resourceIdentifier: string, action: Action): Array<Record<string, string[]>> {
  return [{ oauth2: [scopedName(resourceIdentifier, requiredScope(action))] }];
}

/** An OpenAPI operation object (only the fields we populate). */
interface Operation {
  operationId: string;
  summary: string;
  description?: string;
  security?: Array<Record<string, string[]>>;
  requestBody?: unknown;
  parameters?: unknown[];
  responses: Record<string, unknown>;
}

function jsonBody(schema: JsonSchema, required = true): unknown {
  return { required, content: { "application/json": { schema } } };
}

function jsonResponseSpec(description: string, schema?: JsonSchema): unknown {
  return {
    description,
    ...(schema ? { content: { "application/json": { schema } } } : {}),
  };
}

const PROBLEM_RESPONSE = {
  description: "Error (RFC 9457 problem+json)",
  content: {
    "application/problem+json": {
      schema: {
        type: "object",
        properties: {
          type: { type: "string" },
          title: { type: "string" },
          status: { type: "integer" },
          detail: { type: "string" },
          reason: {
            type: "string",
            description:
              "A stable reason a program can read, on some 409 answers: steer_unsupported, session_deleting (a delete was accepted for the session and it is not deleted yet, so a prompt, a link, a wait and every other change are refused), or idempotency-key-in-progress (another call with the same Idempotency-Key is still running; send the same key again).",
          },
        },
        required: ["type", "title", "status"],
      },
    },
  },
};

const NULLABLE_STRING = { type: ["string", "null"] };

/** The answer of GET /v1/sessions/{id}/activity (ViewActivity in core's service/activity.ts). */
const ACTIVITY_SCHEMA = {
  type: "object",
  properties: {
    session: {
      type: "object",
      properties: {
        status: { type: "string" },
        deleting: { type: "boolean" },
        deletedReason: { type: "string", enum: ["external", "unconfirmed"] },
      },
      required: ["status", "deleting"],
    },
    rows: {
      type: "array",
      items: {
        oneOf: [
          {
            type: "object",
            properties: {
              kind: { const: "step" },
              id: { type: "string" },
              turnId: NULLABLE_STRING,
              title: { type: "string" },
              status: { type: "string" },
              command: { type: "string", maxLength: 200 },
            },
            required: ["kind", "id", "turnId", "title", "status"],
          },
          {
            type: "object",
            properties: {
              kind: { const: "said" },
              turnId: NULLABLE_STRING,
              text: { type: "string" },
              cut: { const: true },
            },
            required: ["kind", "turnId", "text"],
          },
        ],
      },
    },
    turns: {
      type: "array",
      maxItems: 50,
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          status: { type: "string" },
          startedBy: { enum: ["person", "github"] },
          asked: { type: "string", maxLength: 200 },
          reason: NULLABLE_STRING,
          startedAt: NULLABLE_STRING,
          endedAt: NULLABLE_STRING,
        },
        required: ["id", "status", "startedBy", "asked", "reason", "startedAt", "endedAt"],
      },
    },
    queue: {
      type: "object",
      properties: {
        items: {
          type: "array",
          maxItems: 50,
          items: {
            type: "object",
            properties: {
              turnId: { type: "string" },
              status: { enum: ["queued", "delivered", "failed"] },
              asked: { type: "string", maxLength: 200 },
              reason: NULLABLE_STRING,
              queuedAt: { type: "string" },
            },
            required: ["turnId", "status", "asked", "reason", "queuedAt"],
          },
        },
        omitted: { type: "integer", minimum: 0 },
      },
      required: ["items", "omitted"],
    },
    nextCursor: { type: "integer" },
    more: { type: "boolean" },
    earlier: { type: "boolean" },
  },
  required: ["session", "rows", "turns", "queue", "nextCursor", "more", "earlier"],
};

const ACCEPTED_LAUNCH = {
  type: "object",
  properties: { sessionId: { type: "string" }, turnId: { type: ["string", "null"] } },
  required: ["sessionId"],
};

/** Build the complete OpenAPI 3.1 document. */
export function buildOpenApiDocument(config: FacadeConfig): Record<string, unknown> {
  const ri = config.mcpResource;
  const ep = facadeEndpoints(config);

  const sessionSchema = toOpenApiSchema(SessionSchema);
  const turnSchema = toOpenApiSchema(TurnSchema);
  const eventSchema = toOpenApiSchema(EventSchema);

  const idempotencyKeySchema = {
    type: "string",
    minLength: 1,
    maxLength: IDEMPOTENCY_KEY_MAX_LENGTH,
    pattern: IDEMPOTENCY_KEY_PATTERN.source,
  };

  const idempotencyHeader = {
    name: "Idempotency-Key",
    in: "header",
    required: true,
    schema: idempotencyKeySchema,
    description:
      "Required on every POST; stored 24h per subject for replay-safe retries. The call takes the key before it runs: a second call with the same key that arrives while the first is running waits a few seconds and gets the first call's result, or is refused with 409 (type idempotency-key-in-progress, reason idempotency-key-in-progress, Retry-After), and the same key can be sent again. A call that died halfway is finished by a retry with the same key once the first call's hold has run out (35 seconds): one effect, and the answer the first call would have given. Replaying a key with a different request is refused with 422 (idempotency-key-reused).",
  };
  const optionalIdempotencyHeader = {
    ...idempotencyHeader,
    required: false,
    description:
      "Optional here; when sent, stored 24h per subject so a retry is not applied twice, also when it overlaps the first call: a second call that finds the first still running waits a few seconds, then is refused with 409 (idempotency-key-in-progress) and the same key can be sent again. A call that died halfway is finished by a retry with the same key once the first call's hold has run out (35 seconds): one effect, and the answer the first call would have given. Replaying a key with a different request is refused with 422 (idempotency-key-reused).",
  };

  const errorResponses = {
    "400": PROBLEM_RESPONSE,
    "401": PROBLEM_RESPONSE,
    "403": PROBLEM_RESPONSE,
    "404": PROBLEM_RESPONSE,
    "409": PROBLEM_RESPONSE,
    "422": PROBLEM_RESPONSE,
    "429": PROBLEM_RESPONSE,
    "501": PROBLEM_RESPONSE,
  };

  const paths: Record<string, Record<string, Operation>> = {
    "/capabilities": {
      get: {
        operationId: "getCapabilities",
        summary: "Advertised capabilities, kiro-cli version, and active session count.",
        security: securityFor(ri, "read"),
        responses: { "200": jsonResponseSpec("Capabilities snapshot"), ...errorResponses },
      },
    },
    "/models": {
      get: {
        operationId: "listModels",
        summary: "Models offered by the running agent.",
        security: securityFor(ri, "read"),
        responses: { "200": jsonResponseSpec("Model list"), ...errorResponses },
      },
    },
    "/sessions": {
      get: {
        operationId: "listSessions",
        summary: "List the caller's sessions.",
        security: securityFor(ri, "read"),
        parameters: queryParams(toOpenApiSchema(ListSessionsQuerySchema)),
        responses: {
          "200": jsonResponseSpec("Session page", {
            type: "object",
            properties: {
              sessions: { type: "array", items: sessionSchema },
              cursor: { type: "string" },
            },
            required: ["sessions"],
          }),
          ...errorResponses,
        },
      },
      post: {
        operationId: "launchSession",
        summary: "Launch a new cloud session (enqueues a command).",
        security: securityFor(ri, "launch"),
        parameters: [idempotencyHeader],
        requestBody: jsonBody(toOpenApiSchema(LaunchSessionSchema)),
        responses: { "202": jsonResponseSpec("Accepted", ACCEPTED_LAUNCH), ...errorResponses },
      },
    },
    "/sessions/adopt": {
      post: {
        operationId: "adoptSession",
        summary: "Adopt an existing Kiro cloud session.",
        security: securityFor(ri, "launch"),
        parameters: [idempotencyHeader],
        requestBody: jsonBody(toOpenApiSchema(AdoptSessionSchema)),
        responses: { "202": jsonResponseSpec("Accepted", sessionSchema), ...errorResponses },
      },
    },
    "/sessions/{id}": {
      get: {
        operationId: "getSession",
        summary: "Fetch one session.",
        security: securityFor(ri, "read"),
        parameters: [pathParam("id")],
        responses: { "200": jsonResponseSpec("Session", sessionSchema), ...errorResponses },
      },
      delete: {
        operationId: "deleteSession",
        summary: "Permanently delete a session and its cloud sandbox.",
        description:
          "Answers at once, and does not wait for a turn. A running turn is ended within about a minute and fails with session_deleted, so the work in progress is lost; what it already pushed to GitHub may remain. From the answer on the session reads deleting: true until it is deleted, takes no new prompt, link or wait (409, reason session_deleting), and still counts toward the limit of cloud sessions. Deleting it again, unlinking a pull request and stopping a wait are accepted.",
        security: securityFor(ri, "delete"),
        parameters: [pathParam("id")],
        responses: { "202": jsonResponseSpec("Accepted"), ...errorResponses },
      },
    },
    "/sessions/{id}/turns": {
      post: {
        operationId: "createTurn",
        summary: "Send a prompt as a new turn (enqueues a command).",
        security: securityFor(ri, "prompt"),
        parameters: [pathParam("id"), idempotencyHeader],
        requestBody: jsonBody(toOpenApiSchema(CreateTurnSchema)),
        responses: { "202": jsonResponseSpec("Accepted", turnSchema), ...errorResponses },
      },
    },
    "/sessions/{id}/turns/{turnId}": {
      get: {
        operationId: "getTurn",
        summary:
          "Fetch one turn, also of the caller's own deleted session (404 for a missing or another user's session).",
        security: securityFor(ri, "read"),
        parameters: [pathParam("id"), pathParam("turnId")],
        responses: { "200": jsonResponseSpec("Turn", turnSchema), ...errorResponses },
      },
    },
    "/sessions/{id}/state": {
      get: {
        operationId: "getSessionState",
        summary:
          "The caller's own session's status, deleted included (404 for a missing or another user's session).",
        security: securityFor(ri, "read"),
        parameters: [pathParam("id")],
        responses: {
          "200": jsonResponseSpec("Session state", {
            type: "object",
            properties: {
              id: { type: "string" },
              status: { type: "string" },
              updatedAt: { type: "string" },
              deletedReason: { type: "string", enum: ["external", "unconfirmed"] },
            },
            required: ["id", "status", "updatedAt"],
          }),
          ...errorResponses,
        },
      },
    },
    "/sessions/{id}/events": {
      get: {
        operationId: "getEvents",
        summary: "Long-poll the session's cursor-ordered event log.",
        security: securityFor(ri, "read"),
        parameters: [pathParam("id"), ...queryParams(toOpenApiSchema(EventsQuerySchema))],
        responses: {
          "200": jsonResponseSpec("Events page", {
            type: "object",
            properties: {
              events: { type: "array", items: eventSchema },
              nextCursor: { type: "integer" },
              turnStatus: { type: ["string", "null"] },
              deleting: {
                const: true,
                description:
                  "Present only while the session is being deleted. A poll that began before the delete was accepted answers as soon as it is, with what it has.",
              },
              held: {
                const: true,
                description:
                  "Present when later events are stored but held back: an event that took its number earlier is not stored yet. Poll again with nextCursor.",
              },
            },
            required: ["events", "nextCursor"],
          }),
          ...errorResponses,
        },
      },
    },
    "/sessions/{id}/activity": {
      get: {
        operationId: "getActivity",
        summary:
          "What the session view shows of a session, in one bounded read: steps and texts, the turns with who started them and what they were asked, the queue, the status and a cursor. At most 200 events, 50 turns, 50 queued prompts and 120,000 characters counted as an MCP result sends it. Answers for the caller's own deleted session (status deleted, no rows); 404 for a missing or another user's session.",
        security: securityFor(ri, "read"),
        parameters: [
          pathParam("id"),
          {
            name: "after",
            in: "query",
            required: false,
            schema: { type: "integer", minimum: 0 },
            description:
              "The last event seq read (nextCursor). Without it the answer starts 200 events before the session's last.",
          },
          {
            name: "turns",
            in: "query",
            required: false,
            style: "form",
            explode: true,
            schema: { type: "array", items: { type: "string" }, maxItems: 50 },
            description:
              "Turns the view shows as running; each is in the answer with its record. Repeat the parameter, or give one comma-separated list.",
          },
        ],
        responses: {
          "200": jsonResponseSpec("Activity", ACTIVITY_SCHEMA),
          ...errorResponses,
        },
      },
    },
    "/sessions/{id}/cancel": {
      post: {
        operationId: "cancelTurn",
        summary: "Cancel the active turn (enqueues a command).",
        security: securityFor(ri, "cancel"),
        parameters: [pathParam("id"), idempotencyHeader],
        responses: { "202": jsonResponseSpec("Accepted"), ...errorResponses },
      },
    },
    "/sessions/{id}/permissions": {
      get: {
        operationId: "listPermissions",
        summary: "List the session's permission requests.",
        security: securityFor(ri, "read"),
        parameters: [
          pathParam("id"),
          { name: "status", in: "query", required: false, schema: { type: "string" } },
        ],
        responses: {
          "200": jsonResponseSpec("Permissions", {
            type: "object",
            properties: { permissions: { type: "array", items: { type: "object" } } },
            required: ["permissions"],
          }),
          ...errorResponses,
        },
      },
    },
    "/sessions/{id}/permissions/{requestId}": {
      post: {
        operationId: "answerPermission",
        summary: "Answer a pending permission request (enqueues a command).",
        security: securityFor(ri, "answerPermission"),
        parameters: [pathParam("id"), pathParam("requestId"), idempotencyHeader],
        requestBody: jsonBody(toOpenApiSchema(AnswerPermissionSchema)),
        responses: { "202": jsonResponseSpec("Accepted"), ...errorResponses },
      },
    },
    "/sessions/{id}/links": {
      post: {
        operationId: "linkPullRequest",
        summary:
          "Link a pull request to the session by hand (owner/repo#n or a PR URL). A PR links to at most one session; a conflicting link is refused with 409.",
        security: securityFor(ri, "link"),
        parameters: [pathParam("id"), idempotencyHeader],
        requestBody: jsonBody(toOpenApiSchema(LinkPullRequestSchema)),
        responses: {
          "200": jsonResponseSpec("Already linked to this session", toOpenApiSchema(LinkSchema)),
          "201": jsonResponseSpec("Linked", toOpenApiSchema(LinkSchema)),
          ...errorResponses,
        },
      },
    },
    "/sessions/{id}/links/{owner}/{repo}/{n}": {
      delete: {
        operationId: "unlinkPullRequest",
        summary: "Remove a pull request link from the session.",
        security: securityFor(ri, "link"),
        parameters: [
          pathParam("id"),
          pathParam("owner"),
          pathParam("repo"),
          pathParam("n"),
          optionalIdempotencyHeader,
        ],
        responses: { "204": jsonResponseSpec("Unlinked"), ...errorResponses },
      },
    },
    "/sessions/{id}/waits": {
      post: {
        operationId: "waitForPullRequest",
        summary:
          "Wake the session once when a pull request it depends on, but does not own, is merged or closed (owner/repo#n or a PR URL). The repo must match ALLOWED_REPOS and may differ from the session's repos. A PR already merged or closed wakes the session at once. Registering twice is a no-op (200).",
        security: securityFor(ri, "link"),
        parameters: [pathParam("id"), idempotencyHeader],
        requestBody: jsonBody(toOpenApiSchema(WaitForPullRequestSchema)),
        responses: {
          "200": jsonResponseSpec("Already waiting", toOpenApiSchema(WaitSchema)),
          "201": jsonResponseSpec("Waiting", toOpenApiSchema(WaitSchema)),
          ...errorResponses,
        },
      },
    },
    "/sessions/{id}/waits/{owner}/{repo}/{n}": {
      delete: {
        operationId: "stopWaitingForPullRequest",
        summary: "Stop waiting for a pull request.",
        security: securityFor(ri, "link"),
        parameters: [
          pathParam("id"),
          pathParam("owner"),
          pathParam("repo"),
          pathParam("n"),
          optionalIdempotencyHeader,
        ],
        responses: { "204": jsonResponseSpec("Stopped"), ...errorResponses },
      },
    },
    "/sessions/{id}/waits/{owner}/{repo}/{n}/state": {
      get: {
        operationId: "getWaitState",
        summary:
          "Where the caller's session's wait for a pull request stands: registered, fired, and its wake (404 for a missing or another user's session).",
        security: securityFor(ri, "read"),
        parameters: [
          pathParam("id"),
          pathParam("owner"),
          pathParam("repo"),
          pathParam("n"),
          ...queryParams(toOpenApiSchema(WaitStateQuerySchema)),
        ],
        responses: { "200": jsonResponseSpec("Wait state"), ...errorResponses },
      },
    },
    "/events": {
      get: {
        operationId: "listFeedEvents",
        summary:
          "The account's change feed: link and wait changes and every wake with its cause, in order, after a cursor (the last seq read). Events are kept 35 days; seq has no gaps, so a jump means expiry.",
        security: securityFor(ri, "read"),
        parameters: queryParams(toOpenApiSchema(FeedQuerySchema)),
        responses: {
          "200": jsonResponseSpec("A page of the feed", toOpenApiSchema(FeedPageSchema)),
          ...errorResponses,
        },
      },
    },
    "/github/unmatched": {
      get: {
        operationId: "listUnmatchedDeliveries",
        summary:
          "Recent GitHub deliveries for allowed repos that matched no session link, so they can be linked by hand.",
        security: securityFor(ri, "read"),
        parameters: queryParams(toOpenApiSchema(UnmatchedQuerySchema)),
        responses: {
          "200": jsonResponseSpec("Unmatched deliveries", {
            type: "object",
            properties: {
              deliveries: { type: "array", items: toOpenApiSchema(UnmatchedDeliverySchema) },
            },
            required: ["deliveries"],
          }),
          ...errorResponses,
        },
      },
    },
    "/sessions/{id}/config": {
      patch: {
        operationId: "setConfig",
        summary: "Change session model/effort/mode (enqueues a command).",
        security: securityFor(ri, "config"),
        parameters: [pathParam("id"), optionalIdempotencyHeader],
        requestBody: jsonBody(toOpenApiSchema(ConfigPatchSchema)),
        responses: { "202": jsonResponseSpec("Accepted"), ...errorResponses },
      },
    },
  };

  return {
    openapi: "3.1.0",
    info: { title: "kiro-remote control plane", version: "1.0.0" },
    servers: [{ url: `${config.publicBaseUrl.replace(/\/+$/, "")}/v1` }],
    components: {
      securitySchemes: {
        oauth2: {
          type: "oauth2",
          flows: {
            authorizationCode: {
              authorizationUrl: ep.authorizationEndpoint,
              tokenUrl: ep.tokenEndpoint,
              refreshUrl: ep.tokenEndpoint,
              scopes: {
                [scopedName(ri, "sessions:read")]: "Read sessions, turns, and events",
                [scopedName(ri, "sessions:write")]:
                  "Launch, prompt, steer, cancel, configure, and answer permissions",
                [scopedName(ri, "sessions:delete")]: "Delete sessions",
              },
            },
          },
        },
      },
    },
    security: [{ oauth2: [] }],
    paths,
  };
}

function pathParam(name: string): unknown {
  return { name, in: "path", required: true, schema: { type: "string" } };
}

/** Flatten a JSON Schema object's properties into OpenAPI query parameters. */
function queryParams(schema: JsonSchema): unknown[] {
  const props = (schema.properties as Record<string, JsonSchema> | undefined) ?? {};
  const required = new Set((schema.required as string[] | undefined) ?? []);
  return Object.entries(props).map(([name, propSchema]) => ({
    name,
    in: "query",
    required: required.has(name),
    schema: propSchema,
  }));
}
