/**
 * A harness for the tests of a retry after a call died: the REST routes over the real Repository
 * on the in-memory DynamoDB, a command queue that deduplicates like the FIFO queue, a GitHub queue
 * that records, and holds at the points a function can end at.
 */

import {
  type Command,
  type IdempotencyReservationItem,
  Repository,
} from "@nikovirtala/kiro-remote-core";
import {
  DedupQueue,
  HoldableDdb,
  MemoryDdb,
  MemoryS3,
  notIdempotency,
  sessionItem,
  touchesIdempotency,
} from "@nikovirtala/kiro-remote-core/testing";
import type { HttpResponse } from "../src/http.ts";
import { route } from "../src/router.ts";
import { authHeader, buildHarness, mintToken } from "./helpers.ts";

export const SUB = "user-1";

/** Holds the call at its first command after it took the key: before anything is written. */
export function afterReservation() {
  let reserved = false;
  return (name: string, input: Record<string, unknown>): boolean => {
    if (name === "UpdateCommand" && touchesIdempotency(name, input)) {
      reserved = true;
    }
    return reserved && notIdempotency(name, input);
  };
}

/** The transaction that stores the result and releases the reservation. */
export const atCompletion = (name: string, input: Record<string, unknown>): boolean =>
  name === "TransactWriteCommand" && JSON.stringify(input).includes('"SK":"A"');

type Held = { entered: Promise<void>; release: () => void };

export function build(options: { start?: number; dedupWindowMs?: number } = {}) {
  const clock = { t: options.start ?? Date.now() };
  const now = () => clock.t;
  const mem = new MemoryDdb();
  const ddb = new HoldableDdb(mem);
  const repo = new Repository({
    ddb: ddb as never,
    s3: new MemoryS3() as never,
    tableName: "t",
    bucketName: "b",
    now,
  });
  const queue = new DedupQueue(now, options.dedupWindowMs);
  const github: Array<Record<string, unknown>> = [];
  let githubHold: { enter: () => void; wait: Promise<void> } | null = null;
  const holdGithub = (): Held => {
    let enter = () => {};
    let release = () => {};
    const entered = new Promise<void>((r) => {
      enter = r;
    });
    const wait = new Promise<void>((r) => {
      release = r;
    });
    githubHold = { enter, wait };
    return { entered, release };
  };
  let n = 0;
  const h = buildHarness({ now, github: { autoCloseOnMerge: "off" } });
  const service = {
    ...h.ctx.service,
    repo,
    queue,
    now,
    newId: () => `id-${++n}`,
    githubQueue: {
      send: async (m: unknown) => {
        const held = githubHold;
        if (held) {
          githubHold = null;
          held.enter();
          await held.wait;
        }
        github.push(m as Record<string, unknown>);
      },
    },
    sleep: async () => {},
  };
  const ctx = { ...h.ctx, repo, service };

  mem.put(sessionItem("s1", { status: "idle", repos: ["acme/app"], createdBy: SUB }));

  const call = (method: string, path: string, key: string | undefined, body?: unknown) =>
    route(ctx, {
      method,
      path,
      query: {},
      params: {},
      host: "kiro.example.com",
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      headers: {
        ...authHeader(mintToken({})),
        ...(key === undefined ? {} : { "idempotency-key": key }),
      },
    }) as Promise<HttpResponse>;

  const rows = (sk: string, pk = ""): number =>
    mem.items().filter((i) => String(i.SK).startsWith(sk) && String(i.PK).startsWith(pk)).length;
  const feed = (type: string): number =>
    mem.items().filter((i) => String(i.PK).startsWith("FEED#") && i.type === type).length;
  const sent = (kind: string): Command[] =>
    queue.sent.filter((c) => c.kind === kind) as unknown as Command[];
  const reservation = (key: string) =>
    mem.get(`IDEMP#${SUB}#${key}`, "R") as unknown as IdempotencyReservationItem | undefined;
  const result = (key: string) => mem.get(`IDEMP#${SUB}#${key}`, "A");

  /** Everything a call can leave behind, to compare a retry with an undisturbed call. */
  const tally = () => ({
    links: rows("LINK#", "SESSION#s1"),
    linkRows: rows("LINK", "GHPR#"),
    waits: rows("WAIT#", "SESSION#s1"),
    feed: Object.fromEntries(
      ["link.added", "link.removed", "wait.registered", "wait.removed"].map((type) => [
        type,
        feed(type),
      ]),
    ),
    // One entry per command id: the same command sent twice is one command (the queue drops the
    // second within five minutes and the bridge after that).
    commands: [...new Map(queue.sent.map((c) => [c.commandId, c.kind])).values()].sort(),
    githubMessages: [...new Set(github.map((m) => JSON.stringify(m)))].sort(),
    reservations: mem.items().filter((i) => i.SK === "R").length,
  });

  return {
    clock,
    mem,
    ddb,
    repo,
    queue,
    github,
    holdGithub,
    ctx,
    service,
    call,
    rows,
    feed,
    sent,
    reservation,
    result,
    tally,
  };
}
export type Built = ReturnType<typeof build>;

/** Timestamps differ between a call at one moment and a retry at a later one. */
export const normalized = (res: HttpResponse): string =>
  res.body.replace(/"(linkedAt|createdAt)":"[^"]*"/g, '"$1":"T"');
