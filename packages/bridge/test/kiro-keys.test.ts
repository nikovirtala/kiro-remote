/**
 * A session runs only with the Kiro key of the login that launched it (docs/design/kiro-accounts.md,
 * KA-1 to KA-10). There is a test for every command that starts an engine, with the key and without.
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  InvalidRequestException,
  ResourceNotFoundException,
  type SecretsManagerClient,
  SecretsManagerServiceException,
} from "@aws-sdk/client-secrets-manager";
import type { Command } from "@nikovirtala/kiro-remote-core";
import { sessionItem } from "@nikovirtala/kiro-remote-core/testing";
import { describe, expect, test } from "vitest";
import { SecretsManagerKiroKeys } from "../src/kiro-keys.ts";
import { createLogger } from "../src/logger.ts";
import { echoed } from "./fake-agent-spawn.ts";
import {
  DETACHED_DONE,
  detachedFirstTurn,
  FOLLOW_UP,
  LAUNCH,
  LAUNCH_NEVER_ENDS,
  launch,
  prompt,
  SID,
  SUB,
  wire,
} from "./queue-harness.ts";
import { initResult } from "./scenarios.ts";

const CLOUD_ID = "sess_08047063-f7b4-4ce5-b79a-2aea9a7a1d29";
const WORK = "work-login";
const HOBBY = "hobby-login";
const IDLE = { status: "idle", kiroSessionId: CLOUD_ID };
const MISSING = "no Kiro key could be read for this login";
/** Kiro's answer to a key that does not own the session: the same as for a deleted one. */
const GONE = {
  initialize: initResult(),
  onLoad: { error: { code: -32000, message: `Session '${CLOUD_ID}' not found` } },
};

const SCHEDULED_MESSAGE =
  "You can't perform this operation on the secret because it was marked for deletion.";

/**
 * The error that the SDK throws for `name`: its own class where it has one, and its generic
 * service exception (what it makes of any other name on the wire) where it has none.
 */
function sdkError(name: string): Error {
  const $metadata = {};
  switch (name) {
    case "ResourceNotFoundException":
      return new ResourceNotFoundException({
        message: "Secrets Manager can't find the specified secret.",
        $metadata,
      });
    case "InvalidRequestException":
      return new InvalidRequestException({ message: SCHEDULED_MESSAGE, $metadata });
    case "TimeoutError":
      // What the SDK's HTTP handler throws when a request takes too long: a plain Error.
      return Object.assign(new Error("Connection timed out after 1000 ms"), { name });
    default:
      return new SecretsManagerServiceException({
        name,
        $fault: "client",
        message: "no",
        $metadata,
      });
  }
}

/** Secrets Manager with the keys in `stored`; `fail` makes every read fail with that error. */
function secretsManager(stored: Record<string, string>) {
  const state = {
    stored,
    fail: null as string | null,
    reads: [] as string[],
    onRead: async () => {},
    logs: [] as string[],
  };
  const client = {
    async send(command: { input: { SecretId: string } }) {
      const id = command.input.SecretId;
      state.reads.push(id);
      await state.onRead();
      const value = state.stored[id.replace("kiro-remote/kiro-api-key/", "")];
      if (state.fail || value === undefined) {
        throw sdkError(state.fail ?? "ResourceNotFoundException");
      }
      return { SecretString: value };
    },
  } as unknown as SecretsManagerClient;
  const logger = createLogger({ level: "debug", sink: (line) => state.logs.push(line) });
  return { state, kiroKeys: new SecretsManagerKiroKeys({ client, logger }) };
}

async function deployed(
  scenarios: unknown[],
  session: Record<string, unknown>,
  stored: Record<string, string> = { [WORK]: "ksk_of_work", [HOBBY]: "ksk_of_hobby" },
) {
  const { state, kiroKeys } = secretsManager(stored);
  const w = await wire(scenarios, {
    // A key in the function's own environment is nobody's.
    env: { KIRO_API_KEY: "ksk_stray", KIRO_API_KEY_SECRET_ARN: "arn:old" },
    kiroKeys,
    session: { createdBy: WORK, ...session },
  });
  return {
    ...w,
    secrets: state,
    keys: () => w.specs.map((s) => s.env.KIRO_API_KEY),
    events: async () => (await w.repo.queryEvents(SID, 0)).map((e) => e.payload),
  };
}

/** The working directory that each `session/load` named. */
const loadedIn = (w: { logLines: string[] }) =>
  (echoed(w.logLines, "fakeAgentLoadParams") as Array<{ cwd: string }>).map((l) => l.cwd);

const command = (kind: "reconcile" | "delete"): Command =>
  ({ kind, sub: SUB, sessionId: SID, commandId: `c-${kind}` }) as Command;

describe("every engine of a session has the key of the login that launched it", () => {
  // Every command below carries `sub: SUB`, which is not the session's login: only createdBy counts.
  test("a launch", async () => {
    const w = await deployed([LAUNCH], {});
    await w.send(launch());
    const created = echoed(w.logLines, "fakeAgentNewSessionParams") as Array<{ cwd: string }>;
    expect(created.map((c) => c.cwd)).toEqual(w.specs.map((s) => s.cwd));
    expect((await w.repo.getSession(SID))?.status).toBe("idle");
    expect(w.keys()).toEqual(["ksk_of_work"]);
    expect(w.secrets.reads).toEqual([`kiro-remote/kiro-api-key/${WORK}`]);
  });

  test("a follow-up, a check and a delete", async () => {
    const w = await deployed([FOLLOW_UP], IDLE);
    await w.send(prompt("t2", "reject"));
    await w.send(command("reconcile"));
    await w.send(command("delete"));
    expect((await w.repo.getTurn(SID, "t2"))?.status).toBe("completed");
    expect(w.keys()).toEqual(["ksk_of_work", "ksk_of_work", "ksk_of_work"]);
    // The follow-up and the check load the session, each in its own engine's directory.
    expect(loadedIn(w)).toEqual(w.specs.slice(0, 2).map((s) => s.cwd));
  });

  test("the catch-up of a detached turn", async () => {
    const w = await deployed([LAUNCH_NEVER_ENDS, DETACHED_DONE], {});
    await detachedFirstTurn(w);
    const [msg] = w.scheduler.scheduled;
    await w.consumer.catchUpOnce(msg as NonNullable<typeof msg>);
    expect((await w.repo.getSession(SID))?.status).toBe("idle");
    expect(w.keys()).toEqual(["ksk_of_work", "ksk_of_work"]);
    expect(loadedIn(w)).toEqual([w.specs[1]?.cwd]);
  });

  test("two logins in one warm container", async () => {
    const w = await deployed([FOLLOW_UP], IDLE);
    await w.repo.putSession(sessionItem("OTHER", { ...IDLE, createdBy: HOBBY }) as never);
    await w.send(prompt("t2", "reject"));
    await w.send({ ...prompt("t3", "reject"), sessionId: "OTHER" } as Command);
    expect(w.keys()).toEqual(["ksk_of_work", "ksk_of_hobby"]);
  });

  test("a key that was replaced or deleted applies to the next command", async () => {
    const w = await deployed([FOLLOW_UP], IDLE);
    await w.send(prompt("t2", "reject"));
    w.secrets.stored[WORK] = "ksk_new";
    await w.send(prompt("t3", "reject"));
    delete w.secrets.stored[WORK];
    await w.send(prompt("t4", "reject"));
    expect(w.keys()).toEqual(["ksk_of_work", "ksk_new"]);
    expect((await w.repo.getTurn(SID, "t4"))?.status).toBe("failed");
  });
});

/** The reason that the log line names: the delete reads it (DL-19, DL-20). */
const reasonsLogged = (w: { secrets: { logs: string[] } }) =>
  w.secrets.logs
    .map((l) => JSON.parse(l) as { message?: string; reason?: string })
    .filter((l) => l.message === "kiro_key_unavailable")
    .map((l) => l.reason);

describe.each([
  ["there is no key", {}, null, "no_key"],
  ["the key is empty", { [WORK]: "" }, null, "no_key"],
  ["the secret was deleted", { [WORK]: "ksk_of_work" }, "InvalidRequestException", "no_key"],
  ["Secrets Manager does not answer", { [WORK]: "ksk_of_work" }, "TimeoutError", "unreadable"],
  ["Secrets Manager throttles", { [WORK]: "ksk_of_work" }, "ThrottlingException", "unreadable"],
  ["access is denied", { [WORK]: "ksk_of_work" }, "AccessDeniedException", "unreadable"],
])("nothing runs when %s", (_what, own, fail, reason) => {
  const without = async (scenarios: unknown[], session: Record<string, unknown>) => {
    const w = await deployed(scenarios, session, { ...own, [HOBBY]: "ksk_of_hobby" });
    w.secrets.fail = fail;
    return w;
  };

  test("a launch fails the session and says why", async () => {
    const w = await without([LAUNCH], {});
    expect((await w.send(launch())).batchItemFailures).toEqual([]);
    expect(w.specs).toEqual([]);
    expect((await w.repo.getSession(SID))?.status).toBe("failed");
    expect(JSON.stringify(await w.events())).toContain(MISSING);
    expect(reasonsLogged(w)).toEqual([reason]);
  });

  test("a follow-up fails its turn, says why, and the session stays", async () => {
    const w = await without([FOLLOW_UP], IDLE);
    expect((await w.send(prompt("t2", "reject"))).batchItemFailures).toEqual([]);
    expect(w.specs).toEqual([]);
    expect((await w.repo.getTurn(SID, "t2"))?.status).toBe("failed");
    const failed = (await w.events()).find((e) => (e as { type: string }).type === "turn.failed");
    expect(failed).toMatchObject({ turnId: "t2", rawType: "kiro_key_unavailable" });
    expect(JSON.stringify(failed)).toContain(MISSING);
    expect((await w.repo.getSession(SID))?.status).toBe("idle");
    expect(w.secrets.reads).not.toContain(`kiro-remote/kiro-api-key/${HOBBY}`);
    expect(reasonsLogged(w)).toEqual([reason]);
  });

  test("a catch-up leaves the turn running for its next round", async () => {
    const w = await deployed([LAUNCH_NEVER_ENDS, DETACHED_DONE], {});
    await detachedFirstTurn(w);
    w.secrets.stored = { ...own };
    w.secrets.fail = fail;
    const [msg] = w.scheduler.scheduled as [NonNullable<(typeof w.scheduler.scheduled)[0]>];
    expect(await w.consumer.catchUpOnce(msg)).toMatchObject({ state: "load_failed" });
    expect((await w.repo.getSession(SID))?.status).toBe("running");
    expect(reasonsLogged(w)).toEqual([reason]);
    w.secrets.stored = { [WORK]: "ksk_of_work" };
    w.secrets.fail = null;
    expect(await w.consumer.catchUpOnce(msg)).toMatchObject({ state: "completed" });
  });

  test("the reconcile leaves the session alone", async () => {
    const w = await without([GONE], IDLE);
    await w.send(command("reconcile"));
    expect(w.specs).toEqual([]);
    expect((await w.repo.getSession(SID))?.status).toBe("idle");
    expect(reasonsLogged(w)).toEqual([reason]);
  });

  // DL-19 and DL-20: a login with no usable key can't ask Kiro, so its record is closed at once as
  // `unconfirmed`; a key that could not be read this time is a failed attempt, tried again.
  test(
    reason === "no_key"
      ? "a delete closes the record at once as unconfirmed"
      : "a delete is tried again and the session stays",
    async () => {
      const w = await without([FOLLOW_UP], IDLE);
      const answer = await w.send(command("delete"));
      expect(w.specs).toEqual([]);
      expect(reasonsLogged(w)).toEqual([reason]);
      const session = await w.repo.getSession(SID);
      if (reason === "no_key") {
        expect(answer.batchItemFailures).toEqual([]);
        expect(session).toMatchObject({ status: "deleted", deletedReason: "unconfirmed" });
      } else {
        expect(answer.batchItemFailures).toEqual([{ itemIdentifier: "m" }]);
        expect(session?.status).toBe("idle");
        expect(session?.deletedReason).toBeUndefined();
      }
    },
  );
});

describe("the key is read before anything about the session changes", () => {
  test.each([
    ["a launch", LAUNCH, {}, () => launch(), {}],
    ["a follow-up", FOLLOW_UP, IDLE, () => prompt("t2", "reject"), {}],
    // A caller's delete writes the mark when it takes the command, before it calls Kiro (task 1.2):
    // the mark is the one change that comes before the key is read, and it can be written again.
    [
      "a delete",
      FOLLOW_UP,
      IDLE,
      () => command("delete"),
      { deleteRequestedAt: expect.any(String) },
    ],
  ])("%s", async (_what, scenario, session, cmd, firstChange) => {
    const w = await deployed([scenario], session);
    const before = await w.repo.getSession(SID);
    const seen: unknown[] = [];
    w.secrets.onRead = async () => {
      seen.push(await w.repo.getSession(SID), await w.events());
    };
    await w.send(cmd());
    expect(seen).toEqual([{ ...before, ...firstChange }, []]);
    expect(await w.repo.getSession(SID)).not.toEqual(before);
  });
});

test("the login is read consistently: the launch follows right behind the session's record", async () => {
  const w = await deployed([LAUNCH], {});
  const send = w.ddb.send.bind(w.ddb);
  // DynamoDB may answer an eventually consistent read as if the record were not there yet.
  w.ddb.send = (async (c: { constructor: { name: string }; input: Record<string, unknown> }) =>
    c.constructor.name === "GetCommand" && !c.input.ConsistentRead
      ? {}
      : send(c as never)) as never;
  await w.send(launch());
  expect(w.keys()).toEqual(["ksk_of_work"]);
  expect((await w.repo.getSession(SID))?.status).toBe("idle");
});

describe("when the engine's directory cannot be made", () => {
  /** A file where the directories go: every attempt to make one fails. */
  const broken = async (scenarios: unknown[], session: Record<string, unknown>) => {
    const w = await deployed(scenarios, session);
    await rm(w.workspaceRoot, { recursive: true });
    await writeFile(w.workspaceRoot, "");
    return w;
  };

  test("a launch fails the session, and a redelivery changes nothing", async () => {
    const w = await broken([LAUNCH], {});
    for (const id of ["m1", "m1"]) {
      expect((await w.send(launch(), id)).batchItemFailures).toEqual([]);
      expect((await w.repo.getSession(SID))?.status).toBe("failed");
    }
    expect(w.specs).toEqual([]);
  });

  test("a follow-up fails its turn, and no catch-up takes an older turn for it", async () => {
    const w = await broken([FOLLOW_UP], IDLE);
    for (const id of ["m1", "m1"]) {
      expect((await w.send(prompt("t2", "reject"), id)).batchItemFailures).toEqual([]);
      expect((await w.repo.getTurn(SID, "t2"))?.status).toBe("failed");
    }
    expect((await w.repo.getSession(SID))?.status).toBe("idle");
    expect(w.scheduler.scheduled).toEqual([]);
    expect(w.specs).toEqual([]);
  });

  test("the reconcile leaves the session, and a delete is tried again", async () => {
    const w = await broken([GONE], IDLE);
    await w.send(command("reconcile"));
    expect((await w.repo.getSession(SID))?.status).toBe("idle");
    // No engine could ask Kiro, so nothing is confirmed: the session stays and the command comes back.
    expect((await w.send(command("delete"))).batchItemFailures).toEqual([{ itemIdentifier: "m" }]);
    expect((await w.repo.getSession(SID))?.status).toBe("idle");
  });
});

test("the log names the login and the reason, and never a key", async () => {
  const w = await deployed([LAUNCH, FOLLOW_UP], {});
  await w.send(launch());
  w.secrets.fail = "ThrottlingException";
  await w.send(prompt("t2", "reject"));
  const logs = w.secrets.logs.join("\n");
  expect(logs).toContain(WORK);
  expect(logs).toContain("ThrottlingException");
  expect(logs).not.toContain("ksk_");
});

describe("an engine starts with nothing of another one", () => {
  test("each gets a new directory, which is gone afterwards", async () => {
    const w = await deployed([FOLLOW_UP], IDLE);
    const engines = join(w.workspaceRoot, "engines");
    // What a crash left behind.
    await mkdir(join(engines, "engine-old"), { recursive: true });
    await writeFile(join(engines, "engine-old", "credentials"), "x");
    await w.send(prompt("t2", "reject"));
    await w.send(prompt("t3", "reject"));
    const homes = w.specs.map((s) => s.env.HOME as string);
    expect(new Set(homes).size).toBe(2);
    // The sessions are loaded with that directory too, not with a shared one.
    expect(loadedIn(w)).toEqual(w.specs.map((s) => s.cwd));
    expect(await readdir(engines)).toEqual([]);
  });

  test("the directory is new, empty and holds everything the engine writes", async () => {
    const { withEngineHome } = await import("../src/engine-home.ts");
    const w = await deployed([LAUNCH], {});
    const logger = createLogger({ level: "error", sink: () => {} });
    const old = join(w.workspaceRoot, "engines", "engine-old");
    await mkdir(old, { recursive: true });
    const root = await withEngineHome(w.workspaceRoot, logger, async (home) => {
      expect(existsSync(old)).toBe(false);
      for (const dir of [home.home, home.kiroHome, home.workspace, home.tmp]) {
        expect(dir.startsWith(`${home.root}/`)).toBe(true);
        expect((await stat(dir)).isDirectory()).toBe(true);
      }
      expect(await readdir(home.kiroHome)).toEqual([]);
      expect(await readdir(home.workspace)).toEqual([]);
      return home.root;
    });
    expect(existsSync(root)).toBe(false);
  });

  test("the child process inherits no variable of the function", async () => {
    // A real child, with the function's credentials around it.
    const script = `
      const { defaultSpawn } = await import(${JSON.stringify(new URL("../src/transport.ts", import.meta.url).href)});
      const child = defaultSpawn({ command: process.execPath, args: ["-p", "JSON.stringify(process.env)"], env: { KIRO_API_KEY: "ksk_own" } });
      child.stdout.pipe(process.stdout);`;
    const { stdout } = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf8",
      env: {
        AWS_ACCESS_KEY_ID: "a",
        AWS_SECRET_ACCESS_KEY: "s",
        AWS_SESSION_TOKEN: "t",
        TABLE_NAME: "t",
      },
    });
    expect(JSON.parse(stdout)).toEqual({ KIRO_API_KEY: "ksk_own" });
  });
});
