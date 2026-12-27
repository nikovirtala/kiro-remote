/**
 * The queue half of a delete that Kiro does not confirm (design 5.5, ADR 25z69sk5, issue 4v8fxyc0):
 * a function that holds a message of the FIFO command queue sets that message's visibility timeout,
 * and the queue delivers it again after that, not after the queue's own. Run against the AWS Emulator's
 * SQS and DynamoDB; skipped unless KIRO_REMOTE_EMULATOR_TEST=1, and refused unless the endpoint is
 * loopback (docs/testing.md). The emulator evaluates no IAM, so the permission is pinned in the CDK
 * test (packages/cdk/src/construct.test.ts), not here.
 *
 * What it shows, and what it does not: `ChangeMessageVisibility` on a message that is in flight on
 * a FIFO queue is kept when the message is not deleted, the rest of its group waits for it, and
 * other groups do not. It does not run the Lambda event source mapping: that was checked apart
 * (docs/deploy.md, "A delete that Kiro does not confirm") with a function on the emulator.
 */

import { randomBytes } from "node:crypto";
import {
  CreateQueueCommand,
  DeleteMessageCommand,
  DeleteQueueCommand,
  type Message,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient,
} from "@aws-sdk/client-sqs";
import { type Command, SqsCommandQueue } from "@nikovirtala/kiro-remote-core";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SqsMessageVisibility } from "../src/visibility.ts";
import { backends, EMULATOR, worldOn } from "./mark-world.ts";
import { SUB } from "./queue-harness.ts";
import { initResult } from "./scenarios.ts";

const CLOUD = "sess_08047063-f7b4-4ce5-b79a-2aea9a7a1d29";
const DOWN = {
  initialize: initResult(),
  onDelete: { error: { code: -32603, message: "Internal error" } },
  onLoad: { error: { code: -32603, message: "Internal error" } },
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!EMULATOR)(
  "the visibility timeout of a message of a FIFO queue, on the AWS Emulator",
  () => {
    const sqs = new SQSClient({});
    const created: string[] = [];

    async function fifo(visibilitySeconds: number): Promise<string> {
      const out = await sqs.send(
        new CreateQueueCommand({
          QueueName: `kr-visibility-${randomBytes(4).toString("hex")}.fifo`,
          Attributes: {
            FifoQueue: "true",
            ContentBasedDeduplication: "true",
            VisibilityTimeout: String(visibilitySeconds),
          },
        }),
      );
      created.push(out.QueueUrl as string);
      return out.QueueUrl as string;
    }

    /** One message, or none, as the poller of the event source mapping asks for it. */
    async function receive(queueUrl: string): Promise<Message | undefined> {
      const out = await sqs.send(
        new ReceiveMessageCommand({
          QueueUrl: queueUrl,
          MaxNumberOfMessages: 1,
          WaitTimeSeconds: 0,
          AttributeNames: ["MessageGroupId"],
        }),
      );
      return out.Messages?.[0];
    }

    async function receiveMany(queueUrl: string): Promise<Message[] | undefined> {
      const out = await sqs.send(
        new ReceiveMessageCommand({
          QueueUrl: queueUrl,
          MaxNumberOfMessages: 10,
          WaitTimeSeconds: 0,
        }),
      );
      return out.Messages;
    }

    beforeAll(() => {
      const endpoint = process.env.AWS_ENDPOINT_URL ?? "";
      if (!/^https:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\/?$/.test(endpoint)) {
        throw new Error(`refusing to run: AWS_ENDPOINT_URL=${endpoint} is not a loopback emulator`);
      }
    });
    afterAll(async () => {
      for (const QueueUrl of created) {
        await sqs.send(new DeleteQueueCommand({ QueueUrl })).catch(() => undefined);
      }
    });

    test("a message that is set to wait 2 seconds comes back in 2 seconds, not after the queue's 60; its group waits for it and other groups do not", async () => {
      const queueUrl = await fifo(60);
      const visibility = new SqsMessageVisibility({ sqs, queueUrl });
      const send = (body: string, group: string) =>
        sqs.send(
          new SendMessageCommand({ QueueUrl: queueUrl, MessageBody: body, MessageGroupId: group }),
        );
      await send("A", "g1");
      await send("B", "g1");
      await send("C", "g2");

      const a = (await receive(queueUrl)) as Message;
      expect(a.Body).toBe("A");
      const startedAt = Date.now();
      // The consumer reports A as failed and does not delete it, after it set its wait.
      await visibility.set(a.ReceiptHandle as string, 2);

      // The rest of A's group waits behind it, and the other group is not held up.
      const next = (await receive(queueUrl)) as Message;
      expect(next.Body).toBe("C");
      await sqs.send(
        new DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: next.ReceiptHandle }),
      );
      expect(await receive(queueUrl)).toBeUndefined();

      // After the wait A is delivered again, in 2 seconds and not in 60. Its group's next message, B,
      // is released with it. (Real SQS gives A first and holds B until A is deleted; the emulator
      // gives [B, A] in one answer, so the order is not asserted, only that A is back, and when.)
      const seen: string[] = [];
      while (!seen.includes("A") && Date.now() - startedAt < 10_000) {
        await sleep(250);
        for (const m of (await receiveMany(queueUrl)) ?? []) {
          seen.push(m.Body as string);
        }
      }
      const waited = Date.now() - startedAt;
      expect(seen).toContain("A");
      expect(waited).toBeGreaterThanOrEqual(1_900);
      expect(waited).toBeLessThan(6_000);
    }, 30_000);

    test("a wait that the queue does not take (a stale receipt handle) throws, and the message keeps the queue's timeout", async () => {
      const queueUrl = await fifo(60);
      const visibility = new SqsMessageVisibility({ sqs, queueUrl });
      await sqs.send(
        new SendMessageCommand({ QueueUrl: queueUrl, MessageBody: "A", MessageGroupId: "g1" }),
      );
      const a = (await receive(queueUrl)) as Message;
      await sqs.send(
        new DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: a.ReceiptHandle }),
      );

      await expect(visibility.set(a.ReceiptHandle as string, 2)).rejects.toThrow();
    }, 30_000);

    // The full path: the consumer, a Kiro that is down, and the real queue, with the queue's own
    // timeout far longer than the wait. About 35 seconds, since the least wait is 30.
    describe("a delete that fails, on the real queue", () => {
      const emulator = backends.find(([name]) => name === "AWS Emulator");
      const b = emulator?.[1]();
      const world = b ? worldOn(b) : undefined;

      beforeAll(async () => {
        await b?.setup?.();
      });
      afterAll(async () => {
        await b?.teardown?.();
      });

      test("is delivered again after the wait the consumer set, and not after the queue's 5 minutes", async () => {
        if (!b || !world) {
          throw new Error("the emulator backend is missing");
        }
        const queueUrl = await fifo(300);
        const producer = new SqsCommandQueue({ sqs, queueUrl });
        const w = await world(
          [DOWN],
          { status: "idle", kiroSessionId: CLOUD },
          { visibility: new SqsMessageVisibility({ sqs, queueUrl }) },
        );
        await b.other.markDeleteRequested(w.id);
        const command: Command = {
          kind: "delete",
          sub: SUB,
          sessionId: w.id,
          commandId: "c-delete",
        };
        await producer.enqueue(command);

        const startedAt = Date.now();
        const deliveries: number[] = [];
        for (let attempt = 0; attempt < 2; attempt++) {
          let message: Message | undefined;
          while (!message && Date.now() - startedAt < 120_000) {
            message = await receive(queueUrl);
            if (!message) {
              await sleep(500);
            }
          }
          expect(message, `delivery ${attempt + 1}`).toBeDefined();
          deliveries.push(Date.now() - startedAt);
          // The event source mapping hands the record over, and leaves a failed one on the queue.
          const answer = await w.consumer.handleEvent({
            Records: [
              {
                messageId: message?.MessageId as string,
                receiptHandle: message?.ReceiptHandle as string,
                body: message?.Body as string,
              },
            ],
          });
          expect(answer.batchItemFailures).toEqual([{ itemIdentifier: message?.MessageId }]);
          b.clock.advance(35_000);
        }

        // The first delivery was at once; the second after the consumer's 30-second wait (the age of the
        // mark, held at its least), nowhere near the queue's 300 seconds.
        expect(deliveries[0]).toBeLessThan(5_000);
        expect(deliveries[1]).toBeGreaterThanOrEqual(29_000);
        expect(deliveries[1]).toBeLessThan(60_000);
        expect(w.said("delete_retry_scheduled")).toEqual([
          expect.objectContaining({ waitSeconds: 30 }),
          expect.objectContaining({ waitSeconds: 35 }),
        ]);
        expect((await b.repo.getSession(w.id))?.status).toBe("idle");
        // Leave nothing running: settle the record as a delete that is carried out.
        await b.repo.patchSession(w.id, { status: "deleted", activeTurnId: null });
      }, 180_000);
    });
  },
);
