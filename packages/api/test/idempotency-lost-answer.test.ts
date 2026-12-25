/**
 * A retry whose takeover of the key had its own answer lost (the SDK sends the write again and the
 * second fails its condition against the item the first wrote), and a retry whose check of a
 * wait cannot be asked for. Over the REST routes, on the in-memory DynamoDB; the emulator tests
 * (`idempotency-lost-answer-emulator.test.ts`) prove the conditional writes on DynamoDB itself.
 *
 *  - Link, unlink, wait and stop waiting mint no ids, so a takeover cannot be told from a fresh key
 *    by its ids. The item says who it was taken over from, so nothing is inferred.
 *  - A recovered run does not delete a wait it cannot tell is its own, and a wait whose check
 *    could not be asked for stays registered and recorded (the sweep reads it).
 */

import { IDEMPOTENCY_RESERVATION_MS, type PrWaitItem } from "@nikovirtala/kiro-remote-core";
import { touchesIdempotency } from "@nikovirtala/kiro-remote-core/testing";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  afterReservation,
  atCompletion,
  type Built,
  build,
  normalized,
  SUB,
} from "./retry-harness.ts";

const PR = "acme/app#7";
const LINKS = "/v1/sessions/s1/links";
const WAITS = "/v1/sessions/s1/waits";

/** The reservation write of every call from now on is sent twice, as the SDK does after a lost answer. */
function loseTheAnswerToTheReservation(t: Built): void {
  const send = t.ddb.send.bind(t.ddb);
  t.ddb.send = async (cmd) => {
    if (cmd.constructor.name === "UpdateCommand" && touchesIdempotency("", cmd.input)) {
      await send(cmd).catch(() => undefined);
    }
    return send(cmd);
  };
}

/** The call ends where `hold` says; its reservation then runs out. */
async function dieAt(
  t: Built,
  hold: { entered: Promise<void> },
  start: () => Promise<unknown>,
): Promise<void> {
  void start();
  await hold.entered;
  t.clock.t += IDEMPOTENCY_RESERVATION_MS + 1;
}

const waiting = async (t: Built): Promise<void> => {
  expect((await t.call("POST", WAITS, "k-setup-wait", { pr: PR })).status).toBe(201);
  t.github.length = 0;
};
const linked = async (t: Built): Promise<void> => {
  expect((await t.call("POST", LINKS, "k-setup", { pr: PR })).status).toBe(201);
};

describe("a takeover whose own answer was lost", () => {
  test("link: the retry answers 201, as the call did", async () => {
    const t = build();
    const start = () => t.call("POST", LINKS, "k-l", { pr: PR });
    await dieAt(t, t.ddb.holdNext(atCompletion), start);
    loseTheAnswerToTheReservation(t);

    const retry = await start();

    const undisturbed = await build().call("POST", LINKS, "k-u", { pr: PR });
    expect(retry.status).toBe(201);
    expect(normalized(retry)).toBe(normalized(undisturbed));
    expect(t.rows("LINK#", "SESSION#s1")).toBe(1);
    expect(t.feed("link.added")).toBe(1);
  });

  test("unlink: the retry answers 204", async () => {
    const t = build();
    await linked(t);
    const start = () => t.call("DELETE", `${LINKS}/acme/app/7`, "k-u");
    await dieAt(t, t.ddb.holdNext(atCompletion), start);
    loseTheAnswerToTheReservation(t);

    const retry = await start();

    expect(retry.status).toBe(204);
    expect(t.rows("LINK#", "SESSION#s1")).toBe(0);
    expect(t.feed("link.removed")).toBe(1);
  });

  test("wait: the retry of a wait that fired registers no second one", async () => {
    const t = build();
    const start = () => t.call("POST", WAITS, "k-w", { pr: PR });
    await dieAt(t, t.holdGithub(), start);
    // The PR merged and the wait fired: its row is gone.
    expect(await t.repo.deleteWait("s1", PR, { reason: "stopped", source: "webhook" })).toBe(true);
    loseTheAnswerToTheReservation(t);

    const retry = await start();

    expect(retry.status).toBe(201);
    expect(t.rows("WAIT#", "SESSION#s1")).toBe(0);
    expect(t.feed("wait.registered")).toBe(1);
  });

  test("stop waiting: the retry answers 204", async () => {
    const t = build();
    await waiting(t);
    const start = () => t.call("DELETE", `${WAITS}/acme/app/7`, "k-s");
    await dieAt(t, t.ddb.holdNext(atCompletion), start);
    loseTheAnswerToTheReservation(t);

    const retry = await start();

    expect(retry.status).toBe(204);
    expect(t.feed("wait.removed")).toBe(1);
  });

  test("a call with ids (a prompt): the retry runs under the dead call's ids, one turn", async () => {
    const t = build();
    const start = () =>
      t.call("POST", "/v1/sessions/s1/turns", "k-p", { prompt: "hi", whenBusy: "steer" });
    await dieAt(t, t.ddb.holdNext(atCompletion), start);
    const reserved = t.reservation("k-p");
    loseTheAnswerToTheReservation(t);

    const retry = await start();

    expect(retry.status).toBe(202);
    expect(t.rows("QPROMPT#")).toBe(1);
    expect(new Set(t.queue.sent.map((c) => c.commandId)).size).toBe(1);
    expect(reserved?.ids.length).toBeGreaterThan(0);
  });

  test("a takeover with no recorded effect is a takeover too (the first call died before its write)", async () => {
    const t = build();
    const start = () => t.call("POST", LINKS, "k-l", { pr: PR });
    await dieAt(t, t.ddb.holdNext(afterReservation()), start);
    loseTheAnswerToTheReservation(t);

    const taken = await t.repo.reserveIdempotency(SUB, "k-l", {
      owner: "retry",
      fingerprint: t.reservation("k-l")?.fingerprint ?? "",
      ids: [],
    });

    expect(taken).toEqual({ outcome: "reserved", ids: [], recovered: true });
  });

  test("a fresh key whose answer was lost is not a takeover", async () => {
    const t = build();
    loseTheAnswerToTheReservation(t);
    const taken = await t.repo.reserveIdempotency(SUB, "k-new", {
      owner: "a",
      fingerprint: "f",
      ids: [],
    });
    expect(taken).toEqual({ outcome: "reserved", ids: [], recovered: false });
  });
});

/** The queue refuses the message that asks for the check of the PR. */
const refuseTheCheck = (t: Built): void => {
  t.service.githubQueue.send = async () => {
    throw new Error("the GitHub queue refuses the message");
  };
};

describe("a wait whose check cannot be asked for", () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    warn.mockRestore();
  });

  test("a recovered run does not delete the wait another call registered, and answers 201", async () => {
    const t = build();
    const start = () => t.call("POST", WAITS, "k-w", { pr: PR });
    await dieAt(t, t.holdGithub(), start);
    // The first call's wait fired and is gone; another call registered a new one and was answered 201.
    await t.repo.deleteWait("s1", PR, { reason: "stopped", source: "webhook" });
    expect((await t.call("POST", WAITS, "k-other", { pr: PR })).status).toBe(201);
    refuseTheCheck(t);

    const retry = await start();

    expect(t.rows("WAIT#", "SESSION#s1")).toBe(1);
    expect(t.feed("wait.removed")).toBe(1);
    expect(retry.status).toBe(201);
  });

  test("a recovered run keeps the record that the wait was made, so the next retry does not register a second", async () => {
    const t = build();
    const start = () => t.call("POST", WAITS, "k-w", { pr: PR });
    await dieAt(t, t.holdGithub(), start);
    // The wait fired meanwhile.
    await t.repo.deleteWait("s1", PR, { reason: "stopped", source: "webhook" });
    refuseTheCheck(t);

    const first = await start();
    const again = await start();

    expect(first.status).toBe(201);
    expect(again).toEqual(first);
    expect(t.rows("WAIT#", "SESSION#s1")).toBe(0);
    expect(t.feed("wait.registered")).toBe(1);
  });

  test("a first run keeps the wait it made, and answers 201 and has the answer stored", async () => {
    const t = build();
    refuseTheCheck(t);

    const res = await t.call("POST", WAITS, "k-w", { pr: PR });
    const again = await t.call("POST", WAITS, "k-w", { pr: PR });

    expect(res.status).toBe(201);
    expect(again).toEqual(res);
    const wait = t.mem.items().find((i) => String(i.SK).startsWith("WAIT#")) as PrWaitItem;
    expect(wait.pr).toBe(PR);
    expect(t.feed("wait.removed")).toBe(0);
    expect(t.feed("wait.registered")).toBe(1);
    expect(t.result("k-w")).toBeDefined();
    // The refusal is in the log, with the session and the pull request.
    expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
      message: "wait_check_not_asked",
      sessionId: "s1",
      pr: PR,
    });
  });
});
