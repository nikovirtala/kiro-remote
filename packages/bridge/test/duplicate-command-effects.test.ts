/**
 * What the API's retry of a call that died relies on for set config, cancel, answer permission and
 * steer: the same command (same id) delivered a second time, after the command queue's five
 * minutes of content deduplication, has no second effect. These commands keep no row the way a
 * prompt does, so the consumer must find that it already handled the id.
 */

import type { Command } from "@nikovirtala/kiro-remote-core";
import { describe, expect, test } from "vitest";
import {
  detachedFirstTurn,
  FOLLOW_UP,
  LAUNCH,
  LAUNCH_NEVER_ENDS,
  SID,
  SUB,
  wire,
} from "./queue-harness.ts";

type W = Awaited<ReturnType<typeof wire>>;

/** A new Lambda container: nothing in memory, everything durable. */
function freshContainer(w: W): void {
  (w.consumer as unknown as { runtimes: Map<string, unknown> }).runtimes.clear();
}

const base = { sub: SUB, sessionId: SID } as const;
const setConfig: Command = { ...base, kind: "setConfig", commandId: "c-config", model: "m1" };
const answer: Command = {
  ...base,
  kind: "answerPermission",
  commandId: "c-answer",
  requestId: "r1",
  optionId: "allow",
};
const cancel: Command = { ...base, kind: "cancel", commandId: "c-cancel" };
const steer: Command = { ...base, kind: "steer", commandId: "c-steer", content: "go on" };

const rejections = async (w: W) =>
  (await w.repo.queryEvents(SID, 0)).filter((e) => e.rawType === "operation_rejected");
const eventCount = async (w: W) => (await w.repo.queryEvents(SID, 0)).length;

describe("a command the queue delivers again after its deduplication window", () => {
  for (const command of [setConfig, answer, cancel]) {
    test(`${command.kind} on an idle session changes nothing, twice`, async () => {
      const w = await wire([LAUNCH]);
      await w.send({
        kind: "launch",
        sub: SUB,
        sessionId: SID,
        commandId: "c-launch",
        prompt: "first",
        repos: ["octo/repo"],
      });
      const before = { events: await eventCount(w), session: await w.repo.getSession(SID) };
      await w.send(command, "first");
      freshContainer(w);
      await w.send(command, "again, ten minutes later");
      expect(await eventCount(w)).toBe(before.events);
      expect(await w.repo.getSession(SID)).toEqual(before.session);
    });
  }

  test("cancel of a running turn is rejected once, not once per delivery", async () => {
    const w = await wire([LAUNCH_NEVER_ENDS]);
    await detachedFirstTurn(w);
    await w.send(cancel, "first");
    expect(await rejections(w)).toHaveLength(1);
    freshContainer(w);
    await w.send(cancel, "again, ten minutes later");
    expect(await rejections(w)).toHaveLength(1);
  });

  test("a record of the handled command that cannot be written does not make the queue deliver it again", async () => {
    const w = await wire([LAUNCH_NEVER_ENDS]);
    await detachedFirstTurn(w);
    const send = w.ddb.send.bind(w.ddb);
    w.ddb.send = async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
      const item = cmd.input.Item as { PK?: string } | undefined;
      if (cmd.constructor.name === "PutCommand" && String(item?.PK).startsWith("CMD#")) {
        throw new Error("the table refuses the record");
      }
      return send(cmd);
    };

    const answer = await w.send(cancel, "first");

    // The command ran (one rejection), and its message is not given back to the queue.
    expect(await rejections(w)).toHaveLength(1);
    expect(answer.batchItemFailures).toEqual([]);
    expect(await w.repo.commandHandled("c-cancel")).toBe(false);
    expect(w.logLines.some((l) => l.includes("command_handled_record_error"))).toBe(true);
  });

  test("a second cancel with another id is still its own rejection", async () => {
    const w = await wire([LAUNCH_NEVER_ENDS]);
    await detachedFirstTurn(w);
    await w.send(cancel, "first");
    await w.send({ ...cancel, commandId: "c-cancel-2" }, "second");
    expect(await rejections(w)).toHaveLength(2);
  });

  test("steer of an idle session runs one turn, not one per delivery", async () => {
    const w = await wire([LAUNCH, FOLLOW_UP, FOLLOW_UP]);
    await w.send({
      kind: "launch",
      sub: SUB,
      sessionId: SID,
      commandId: "c-launch",
      prompt: "first",
      repos: ["octo/repo"],
    });
    const turns = async () =>
      (await w.repo.queryEvents(SID, 0)).filter((e) => e.type === "turn.completed");
    const first = (await turns()).length;
    await w.send(steer, "first");
    const once = (await turns()).length;
    expect(once).toBe(first + 1);
    freshContainer(w);
    await w.send(steer, "again, ten minutes later");
    expect((await turns()).length).toBe(once);
  });
});
