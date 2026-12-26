/**
 * Why a login has no key: none that could be used, or reading it failed this time (docs/design/
 * delete-during-a-turn.md section 5.5, DL-19 and DL-20, issue abdr4kze).
 *
 * The causes run through the real SDK client against a local server that answers as Secrets
 * Manager does on the wire, so the errors are the ones the SDK builds from those answers.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  DecryptionFailure,
  InternalServiceError,
  InvalidRequestException,
  ResourceNotFoundException,
  SecretsManagerClient,
  SecretsManagerServiceException,
} from "@aws-sdk/client-secrets-manager";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  judgeKeyRead,
  KIRO_KEY_UNAVAILABLE_MESSAGE,
  KiroKeyUnavailableError,
  type KiroKeyUnavailableReason,
  SecretsManagerKiroKeys,
} from "../src/kiro-keys.ts";
import { createLogger } from "../src/logger.ts";

const KEY = "ksk_the_real_key";
/** An error text that must never reach a log: it could quote the request or the key. */
const CANARY = "ksk_canary_in_an_error_text";

type Answer = (req: IncomingMessage, res: ServerResponse) => void;

/** An error answer of the JSON 1.1 protocol, as Secrets Manager sends it. */
const fails =
  (type: string, message: string, status = 400): Answer =>
  (_req, res) => {
    res.writeHead(status, {
      "content-type": "application/x-amz-json-1.1",
      "x-amzn-errortype": type,
    });
    res.end(JSON.stringify({ __type: type, Message: message }));
  };

const answers =
  (body: unknown): Answer =>
  (_req, res) => {
    res.writeHead(200, { "content-type": "application/x-amz-json-1.1" });
    res.end(JSON.stringify(body));
  };

let server: Server;
let answer: Answer = () => {};
let requests = 0;
let endpoint = "";

beforeAll(async () => {
  server = createServer((req, res) => {
    requests++;
    req.resume();
    answer(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

/** The reader on the real SDK client, with what the client threw and what was logged. */
function reader(to = endpoint) {
  const client = new SecretsManagerClient({
    region: "us-east-1",
    endpoint: to,
    credentials: { accessKeyId: "a", secretAccessKey: "s" },
    maxAttempts: 1,
    requestHandler: { socketTimeout: 150 },
  });
  const thrown: unknown[] = [];
  const send = client.send.bind(client) as (c: unknown) => Promise<unknown>;
  (client as unknown as { send: typeof send }).send = async (c) => {
    try {
      return await send(c);
    } catch (err) {
      thrown.push(err);
      throw err;
    }
  };
  const logs: string[] = [];
  const logger = createLogger({ level: "debug", sink: (l) => logs.push(l) });
  return { kiroKeys: new SecretsManagerKiroKeys({ client, logger }), thrown, logs };
}

/** The `kiro_key_unavailable` line, parsed. */
const line = (logs: string[]) =>
  logs
    .map((l) => JSON.parse(l) as Record<string, unknown>)
    .filter((l) => l.message === "kiro_key_unavailable");

interface Cause {
  /** What the SDK throws. `null` when the call succeeds. */
  sdk: string | null;
  answer: Answer;
  reason: KiroKeyUnavailableReason;
  cause: string;
  /** The call goes where nothing listens. */
  refused?: true;
  /** The class the SDK throws, where it has one. */
  klass?: new (
    ...args: never[]
  ) => Error;
}

const NOT_FOUND = "Secrets Manager can't find the specified secret.";
const SCHEDULED =
  "You can't perform this operation on the secret because it was marked for deletion.";

const causes: Record<string, Cause> = {
  "a secret that does not exist": {
    sdk: "ResourceNotFoundException",
    answer: fails("ResourceNotFoundException", NOT_FOUND),
    reason: "no_key",
    cause: "ResourceNotFoundException",
    klass: ResourceNotFoundException,
  },
  "a secret that has no current value": {
    sdk: "ResourceNotFoundException",
    answer: fails(
      "ResourceNotFoundException",
      "Secrets Manager can't find the specified secret value for staging label: AWSCURRENT",
    ),
    reason: "no_key",
    cause: "ResourceNotFoundException",
    klass: ResourceNotFoundException,
  },
  "a secret scheduled for deletion": {
    sdk: "InvalidRequestException",
    answer: fails("InvalidRequestException", SCHEDULED),
    reason: "no_key",
    cause: "ScheduledForDeletion",
    klass: InvalidRequestException,
  },
  "an empty value": {
    sdk: null,
    answer: answers({ Name: "n", SecretString: "" }),
    reason: "no_key",
    cause: "EmptySecret",
  },
  "an answer with no value at all": {
    sdk: null,
    answer: answers({ Name: "n" }),
    reason: "no_key",
    cause: "EmptySecret",
  },
  "a binary-only value": {
    sdk: null,
    answer: answers({ Name: "n", SecretBinary: Buffer.from("binary").toString("base64") }),
    reason: "unreadable",
    cause: "BinarySecret",
  },
  "an invalid request with another cause": {
    sdk: "InvalidRequestException",
    answer: fails(
      "InvalidRequestException",
      "The secret is managed by another service, and you must use that service to update it.",
    ),
    reason: "unreadable",
    cause: "InvalidRequestException",
    klass: InvalidRequestException,
  },
  "an invalid request that says nothing": {
    sdk: "InvalidRequestException",
    answer: fails("InvalidRequestException", ""),
    reason: "unreadable",
    cause: "InvalidRequestException",
    klass: InvalidRequestException,
  },
  throttling: {
    sdk: "ThrottlingException",
    answer: fails("ThrottlingException", "Rate exceeded"),
    reason: "unreadable",
    cause: "ThrottlingException",
    klass: SecretsManagerServiceException,
  },
  "access denied": {
    sdk: "AccessDeniedException",
    answer: fails("AccessDeniedException", `User is not authorized ${CANARY}`),
    reason: "unreadable",
    cause: "AccessDeniedException",
    klass: SecretsManagerServiceException,
  },
  "a KMS failure": {
    sdk: "DecryptionFailure",
    answer: fails("DecryptionFailure", `Secrets Manager can't decrypt ${CANARY}`),
    reason: "unreadable",
    cause: "DecryptionFailure",
    klass: DecryptionFailure,
  },
  "a server error": {
    sdk: "InternalServiceError",
    answer: fails("InternalServiceError", "An error occurred on the server side.", 500),
    reason: "unreadable",
    cause: "InternalServiceError",
    klass: InternalServiceError,
  },
  "a network error": {
    sdk: "Error",
    answer: () => {},
    refused: true,
    reason: "unreadable",
    cause: "Error",
  },
  "a timeout": {
    sdk: "TimeoutError",
    // Never answers.
    answer: () => {},
    reason: "unreadable",
    cause: "TimeoutError",
  },
  "an error that is not known": {
    sdk: "SomethingNewException",
    answer: fails("SomethingNewException", `new ${CANARY}`),
    reason: "unreadable",
    cause: "SomethingNewException",
    klass: SecretsManagerServiceException,
  },
};

describe("the reason a login has no key, from what Secrets Manager answers", () => {
  test.each(Object.entries(causes))("%s", async (_what, c) => {
    answer = c.answer;
    const { kiroKeys, thrown, logs } = reader(c.refused ? "http://127.0.0.1:1" : endpoint);

    const err = await kiroKeys.forLogin("work-login").catch((e: unknown) => e);

    // What every caller catches, with the text it always had.
    expect(err).toBeInstanceOf(KiroKeyUnavailableError);
    expect((err as KiroKeyUnavailableError).message).toBe(KIRO_KEY_UNAVAILABLE_MESSAGE);
    expect((err as KiroKeyUnavailableError).name).toBe("KiroKeyUnavailableError");
    expect((err as KiroKeyUnavailableError).reason).toBe(c.reason);
    // The SDK threw what the table says it throws.
    if (c.sdk) {
      expect(thrown).toHaveLength(1);
      expect((thrown[0] as Error).name).toBe(c.sdk);
      if (c.klass) {
        expect(thrown[0]).toBeInstanceOf(c.klass);
      }
    } else {
      expect(thrown).toEqual([]);
    }
    // The log line keeps its name and says which of the two it was, beside the cause.
    expect(line(logs)).toMatchObject([
      { message: "kiro_key_unavailable", userId: "work-login", reason: c.reason, cause: c.cause },
    ]);
    expect(logs.join("\n")).not.toContain(CANARY);
    expect(logs.join("\n")).not.toContain("ksk_");
  });

  test("a key is returned and nothing is logged", async () => {
    answer = answers({ Name: "n", SecretString: KEY });
    const { kiroKeys, logs } = reader();
    expect(await kiroKeys.forLogin("work-login")).toBe(KEY);
    expect(logs).toEqual([]);
  });

  test.each([
    ["is absent", undefined],
    ["is empty", ""],
    ["is not a user id", "work/login"],
  ])("a login id that %s is unreadable, and Secrets Manager is not asked", async (_what, id) => {
    const before = requests;
    const { kiroKeys, logs } = reader();
    const err = await kiroKeys.forLogin(id).catch((e: unknown) => e);
    expect((err as KiroKeyUnavailableError).reason).toBe("unreadable");
    expect(line(logs)).toMatchObject([{ reason: "unreadable", cause: "no_login" }]);
    expect(requests).toBe(before);
  });
});

describe("the rule, for what the SDK would never throw", () => {
  test.each([
    ["a text", "ResourceNotFoundException"],
    ["nothing", undefined],
    ["an object", { name: "ResourceNotFoundException" }],
    [
      "an error that only has the name",
      Object.assign(new Error("x"), { name: "ResourceNotFoundException" }),
    ],
    [
      "an error that only has the name and the text",
      Object.assign(new Error(SCHEDULED), { name: "InvalidRequestException" }),
    ],
  ])("%s counts as not readable", (_what, error) => {
    expect(judgeKeyRead({ kind: "failed", error })).toMatchObject({ reason: "unreadable" });
  });

  test("the text of a scheduled deletion is matched in any case, and nothing near it is", () => {
    const invalid = (message: string) =>
      judgeKeyRead({
        kind: "failed",
        error: new InvalidRequestException({ message, $metadata: {} }),
      });
    expect(invalid(SCHEDULED.toUpperCase())).toMatchObject({ reason: "no_key" });
    expect(invalid("The secret was not marked for deletion")).toMatchObject({
      reason: "unreadable",
    });
    expect(invalid("You can't enable rotation on this secret")).toMatchObject({
      reason: "unreadable",
    });
  });

  test("an error made without a reason is the one that closes nothing", () => {
    expect(new KiroKeyUnavailableError().reason).toBe("unreadable");
  });
});
