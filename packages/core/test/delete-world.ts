/**
 * The service layer over the real Repository, on the in-memory fake and on the AWS Emulator's
 * DynamoDB (skipped unless KIRO_REMOTE_EMULATOR_TEST=1, and refused unless AWS_ENDPOINT_URL is a
 * loopback address; see docs/testing.md), for the tests of an accepted delete (task 1.4, issue
 * 9gb0zaa7). The command queue records, in order, with the repository's own calls that a delete
 * makes, so that a test can say in which order the delete did its three steps.
 */

import { randomBytes } from "node:crypto";
import {
  CreateTableCommand,
  DeleteTableCommand,
  DescribeTableCommand,
  DynamoDBClient,
} from "@aws-sdk/client-dynamodb";
import { DeleteCommand, DynamoDBDocumentClient, PutCommand } from "@aws-sdk/lib-dynamodb";
import {
  type Command,
  type CommandQueue,
  type Principal,
  Repository,
  type ServiceDeps,
} from "../src/index.ts";
import { InterleavingClient, MemoryDdb, MemoryS3, sessionItem } from "../src/testing/memory-ddb.ts";
import { emulatorEnabled } from "../src/testing/suites.ts";

export const EMULATOR = emulatorEnabled();
export const T0 = Date.parse("2026-12-26T10:00:00Z");
export const OWNER = "user-sub-1";
export const principal: Principal = {
  sub: OWNER,
  clientId: "c",
  scopes: ["sessions:read", "sessions:write", "sessions:delete"],
};

/** A command queue that records what it was given and what the repository did around it. */
export class RecordingQueue implements CommandQueue {
  commands: Command[] = [];
  /** What the delete did, in order: `command`, `mark`, `fail:<turn id>`. */
  order: string[] = [];
  failWith: Error | null = null;
  async enqueue(command: Command): Promise<void> {
    if (this.failWith) {
      throw this.failWith;
    }
    this.commands.push(command);
    this.order.push(`command:${command.kind}`);
  }
}

export interface DeleteBackend {
  name: string;
  client: InterleavingClient;
  repo: Repository;
  queue: RecordingQueue;
  deps: ServiceDeps;
  /** Store an item as it is (a session with the mark, a queued prompt, a link...). */
  put(item: Record<string, unknown>): Promise<void>;
  /** Remove an item: a row that is gone. */
  remove(pk: string, sk: string): Promise<void>;
  /** A session of the owner, under an id of its own. */
  seed(over?: Record<string, unknown>): Promise<string>;
  setup?(): Promise<void>;
  teardown?(): Promise<void>;
}

/** Make the repository's calls that the delete makes write into the queue's order. */
function watch(repo: Repository, queue: RecordingQueue): void {
  const mark = repo.markDeleteRequested.bind(repo);
  repo.markDeleteRequested = async (...args) => {
    queue.order.push("mark");
    return mark(...args);
  };
  const fail = repo.failQueuedPrompt.bind(repo);
  repo.failQueuedPrompt = async (sessionId, id, args) => {
    const failed = await fail(sessionId, id, args);
    if (failed) {
      queue.order.push(`fail:${id}`);
    }
    return failed;
  };
}

let n = 0;
const nextId = () => `SDEL${++n}${randomBytes(2).toString("hex")}`;

function build(
  name: string,
  ddb: unknown,
  table: string,
  put: DeleteBackend["put"],
  remove: DeleteBackend["remove"],
) {
  const client = new InterleavingClient(ddb as never);
  let tick = 0;
  const repo = new Repository({
    ddb: client as never,
    s3: new MemoryS3() as never,
    tableName: table,
    bucketName: "b",
    now: () => T0 + tick++ * 1000,
  });
  const queue = new RecordingQueue();
  watch(repo, queue);
  let ids = 0;
  const deps: ServiceDeps = {
    repo,
    queue,
    allowedRepos: ["octo/*", "acme/*"],
    now: () => T0 + 60_000,
    newId: () => `gen-${++ids}`,
    sleep: async () => {},
  };
  return {
    name,
    client,
    repo,
    queue,
    deps,
    put,
    remove,
    async seed(over: Record<string, unknown> = {}) {
      const id = (over.id as string | undefined) ?? nextId();
      await put(sessionItem(id, { ...over, id }));
      return id;
    },
  };
}

export function memoryDeleteBackend(): DeleteBackend {
  const ddb = new MemoryDdb();
  return build(
    "in-memory fake",
    ddb,
    "t",
    async (item) => {
      ddb.put(item);
    },
    async (pk, sk) => {
      ddb.store.delete(`${pk}\u0000${sk}`);
    },
  );
}

export function emulatorDeleteBackend(): DeleteBackend {
  const table = `kr-delete-${randomBytes(4).toString("hex")}`;
  const raw = new DynamoDBClient({});
  const doc = DynamoDBDocumentClient.from(raw);
  const b = build(
    "AWS Emulator",
    doc,
    table,
    async (item) => {
      await doc.send(new PutCommand({ TableName: table, Item: item }));
    },
    async (pk, sk) => {
      await doc.send(new DeleteCommand({ TableName: table, Key: { PK: pk, SK: sk } }));
    },
  );
  return {
    ...b,
    async setup() {
      const endpoint = process.env.AWS_ENDPOINT_URL ?? "";
      if (!/^https:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\/?$/.test(endpoint)) {
        throw new Error(`refusing to run: AWS_ENDPOINT_URL=${endpoint} is not a loopback emulator`);
      }
      await raw.send(
        new CreateTableCommand({
          TableName: table,
          BillingMode: "PAY_PER_REQUEST",
          AttributeDefinitions: [
            { AttributeName: "PK", AttributeType: "S" },
            { AttributeName: "SK", AttributeType: "S" },
            { AttributeName: "GSI1PK", AttributeType: "S" },
            { AttributeName: "GSI1SK", AttributeType: "S" },
          ],
          KeySchema: [
            { AttributeName: "PK", KeyType: "HASH" },
            { AttributeName: "SK", KeyType: "RANGE" },
          ],
          GlobalSecondaryIndexes: [
            {
              IndexName: "GSI1",
              KeySchema: [
                { AttributeName: "GSI1PK", KeyType: "HASH" },
                { AttributeName: "GSI1SK", KeyType: "RANGE" },
              ],
              Projection: { ProjectionType: "ALL" },
            },
          ],
        }),
      );
      for (let i = 0; i < 30; i++) {
        const d = await raw.send(new DescribeTableCommand({ TableName: table }));
        if (d.Table?.TableStatus === "ACTIVE") {
          return;
        }
        await new Promise((r) => setTimeout(r, 500));
      }
    },
    async teardown() {
      await raw.send(new DeleteTableCommand({ TableName: table })).catch(() => undefined);
    },
  };
}

export const deleteBackends: Array<[string, () => DeleteBackend, boolean]> = [
  ["in-memory fake", memoryDeleteBackend, true],
  ["AWS Emulator", emulatorDeleteBackend, EMULATOR],
];
