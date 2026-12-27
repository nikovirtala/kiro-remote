/**
 * A backend for the tests of the session view that is the real one, in memory: the core
 * {@link Repository} over the in-memory DynamoDB and S3 of core's testing module, behind the
 * {@link InProcessClient}. `readActivity` runs on it as it runs in the API, so what the tools
 * answer here is what they answer there, and the events, turns and queued prompts of a test are
 * written the way the bridge writes them.
 */

import { type ApiContext, route } from "@nikovirtala/kiro-remote-api";
import {
  type Principal,
  Repository,
  type ServiceDeps,
  sessionPk,
  turnSk,
} from "@nikovirtala/kiro-remote-core";
import { MemoryDdb, MemoryS3, sessionItem } from "@nikovirtala/kiro-remote-core/testing";
import { buildHarness, mintToken } from "../../api/test/helpers.ts";
import { InProcessClient } from "../src/client.ts";
import { type FetchLike, HttpClient } from "../src/http-client.ts";
import { MemoryKeychain } from "../src/keychain.ts";

export const OWNER_SUB = "user-1";
/**
 * The times of a world follow the clock of the test: a turn that runs started a few seconds ago,
 * and one that ended did so seconds after it started. A page that treats a turn that began long
 * ago differently (a long turn) then sees the same turns on any day.
 */
const AGO_MS = 10_000;
const at = (base: number, seconds: number) => new Date(base + seconds * 1000).toISOString();

type TurnStatus = "queued" | "running" | "completed" | "failed" | "refused" | "cancelled";

/** What an event of the bridge holds, for the kinds the view reads. */
export const chunk = (turnId: string | null, text: string) => ({
  turnId,
  type: "message.chunk",
  rawType: "agent_message_chunk",
  payload: { type: "message.chunk", content: { type: "text", text } },
});
export const toolCall = (turnId: string | null, id: string, title: string, command?: string) => ({
  turnId,
  type: "tool.call",
  rawType: "tool_call",
  payload: {
    type: "tool.call",
    toolCallId: id,
    title,
    status: "pending",
    payload: {
      sessionUpdate: "tool_call",
      toolCallId: id,
      title,
      ...(command ? { rawInput: { command } } : {}),
    },
  },
});
export const toolUpdate = (turnId: string | null, id: string, status: string) => ({
  turnId,
  type: "tool.update",
  rawType: "tool_call_update",
  payload: {
    type: "tool.update",
    toolCallId: id,
    status,
    payload: { sessionUpdate: "tool_call_update", toolCallId: id, status },
  },
});

export type World = ReturnType<typeof buildWorld>;

/** A real service over memory, owned by `user-1`, with helpers to write a session's history. */
export function buildWorld(
  opts: {
    now?: () => number;
    /** The deployment has the GitHub feature (a queue for the GitHub consumer), with this auto-close setting. */
    github?: { autoClose: "off" | "after_turn" };
  } = {},
) {
  const clock = opts.now ?? Date.now;
  const base = clock() - AGO_MS;
  const ddb = new MemoryDdb();
  const s3 = new MemoryS3();
  const repo = new Repository({
    ddb: ddb as never,
    s3: s3 as never,
    tableName: "t",
    bucketName: "b",
    now: clock,
  });
  const service = {
    repo,
    queue: { enqueue: async () => {} },
    allowedRepos: ["*/*"],
    ...(opts.github
      ? {
          githubQueue: { send: async () => {} },
          githubAutoCloseOnMerge: opts.github.autoClose,
        }
      : {}),
  } as unknown as ServiceDeps;
  const client = new InProcessClient({ service, repo, kiroCliVersion: async () => "1.2.3" });

  /** A session of `owner` (default: user-1). */
  const session = (id: string, over: Record<string, unknown> = {}) =>
    ddb.put(
      sessionItem(id, {
        createdBy: OWNER_SUB,
        GSI1PK: `USER#${over.createdBy ?? OWNER_SUB}`,
        title: `Session ${id}`,
        createdAt: at(base, 0),
        updatedAt: at(base, 1),
        GSI1SK: at(base, 0),
        ...over,
      }),
    );
  const event = (sessionId: string, ev: ReturnType<typeof chunk>) =>
    repo.appendEvent(sessionId, {
      turnId: ev.turnId,
      ts: at(base, 0),
      type: ev.type,
      rawType: ev.rawType,
      replay: false,
      payload: ev.payload,
    });
  /**
   * A turn's row, as the bridge leaves it. A row is written only when there is none (`putTurn`), so
   * a turn that is there already is ended with `finishTurn`, as the bridge's own fixtures do.
   */
  const turn = async (
    sessionId: string,
    id: string,
    status: TurnStatus,
    over: { prompt?: string; github?: boolean } = {},
  ) => {
    const written = await repo.putTurn({
      PK: sessionPk(sessionId),
      SK: turnSk(id),
      id,
      sessionId,
      prompt: over.prompt ?? `prompt of ${id}`,
      status,
      stopReason: null,
      startedAt: at(base, 1),
      endedAt: status === "running" || status === "queued" ? null : at(base, 8),
      metering: null,
      ...(over.github ? { trigger: { source: "github" as const, deliveryIds: ["d1"] } } : {}),
    });
    if (written === "exists" && status !== "running" && status !== "queued") {
      await repo.finishTurn(sessionId, id, { status, stopReason: null });
    }
    return written;
  };
  /** Change fields of a session's record, such as its status, and keep the rest (its event counter too). */
  const patch = (id: string, fields: Record<string, unknown>) => {
    const key = `${sessionPk(id)}\u0000META`;
    const row = ddb.store.get(key) as Record<string, unknown>;
    ddb.store.set(key, { ...row, ...fields });
  };
  return { ddb, s3, repo, service, client, session, event, turn, patch };
}

/** The principal of a login: `user-1` by default, who owns what {@link buildWorld} writes. */
export function login(over: Partial<Principal> = {}): Principal {
  return {
    sub: OWNER_SUB,
    clientId: "cli-client",
    scopes: ["sessions:read"],
    ...over,
  };
}

/** A keychain that holds a token of `who`, as `kiro-remote login` leaves one (for the stdio server). */
export async function keychainFor(who: Principal): Promise<MemoryKeychain> {
  const claims = Buffer.from(
    JSON.stringify({ sub: who.sub, scope: who.scopes.join(" ") }),
  ).toString("base64url");
  const keychain = new MemoryKeychain();
  await keychain.set({
    accessToken: `e30.${claims}.x`,
    refreshToken: "r",
    expiresAt: 4_000_000_000,
    scope: who.scopes.join(" "),
    tokenEndpoint: "https://auth.invalid/oauth/token",
    clientId: who.clientId,
  });
  return keychain;
}

/**
 * The REST API the stdio command calls, in process: the API's own router over this world, with a
 * token for `who`. An {@link HttpClient} on it answers what `kiro-remote mcp` gets from a deployment.
 */
export function restClientFor(
  w: World,
  who: Principal,
  /** Change what the API answers, to play a server that answers differently (an older one). */
  answer: (
    path: string,
    res: { status: number; body: string },
  ) => { status: number; body: string } = (_path, res) => res,
): HttpClient {
  const ctx: ApiContext = { ...buildHarness().ctx, service: w.service, repo: w.repo };
  const token = mintToken({ sub: who.sub, scopes: who.scopes, clientId: who.clientId });
  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const query: Record<string, string> = {};
    for (const [key, value] of u.searchParams) {
      query[key] = query[key] === undefined ? value : `${query[key]},${value}`;
    }
    const res = await route(ctx, {
      method: init.method,
      path: u.pathname,
      query,
      headers: { ...init.headers },
      ...(init.body !== undefined ? { body: init.body } : {}),
      params: {},
      host: "kiro.example.com",
    });
    const out = answer(u.pathname, { status: res.status, body: res.body });
    return { status: out.status, headers: new Headers(), text: async () => out.body };
  };
  return new HttpClient({
    baseUrl: "https://kiro.example.com",
    tokens: { accessToken: async () => token },
    fetch,
  });
}
