/**
 * The Kiro API key of a login, read from Secrets Manager for every command.
 *
 * A session runs only with the key of the login that launched it. When that key cannot be read,
 * for whatever reason, the answer is {@link KiroKeyUnavailableError} and never another key.
 * Nothing is kept: a key that was replaced or deleted applies to the next command. A key is put
 * into the engine's environment and nowhere else, and is never logged.
 */

import {
  GetSecretValueCommand,
  type GetSecretValueCommandOutput,
  InvalidRequestException,
  ResourceNotFoundException,
  type SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import { kiroKeySecretName } from "@nikovirtala/kiro-remote-core";
import type { Logger } from "./logger.ts";

/** Reads the key of one login. */
export interface KiroKeys {
  /**
   * Throws {@link KiroKeyUnavailableError} when there is no key to return. Its `reason` says whether
   * the login has no usable key or whether reading it failed this time.
   */
  forLogin(userId: string | undefined): Promise<string>;
}

/** What a session's event log says, so that whoever reads it knows what to do. */
export const KIRO_KEY_UNAVAILABLE_MESSAGE =
  "no Kiro key could be read for this login. Connect the assistant to kiro-remote again: " +
  "the page after the sign-in asks for the key";

/** `rawType` of the event that says a launch or a turn had no key. */
export const KIRO_KEY_UNAVAILABLE = "kiro_key_unavailable";

/**
 * Why a login has no key to return.
 * - `no_key`: there is none that could be used. The secret does not exist, has no value or is
 *   scheduled for deletion. Asking again gives the same answer until the owner connects again.
 * - `unreadable`: reading failed this time, or the answer is not one that is known to mean `no_key`.
 *   The login may well have a key.
 */
export type KiroKeyUnavailableReason = "no_key" | "unreadable";

/** What happened when the key was asked for. The input of {@link judgeKeyRead}. */
export type KeyRead =
  /** There is no secret name for the login: the id is absent, empty or not a user id. */
  | { kind: "no_login" }
  | { kind: "failed"; error: unknown }
  | { kind: "read"; secret: Pick<GetSecretValueCommandOutput, "SecretString" | "SecretBinary"> };

/** What {@link judgeKeyRead} says when there is no key: the reason and a fixed name, never an error's text. */
export interface KeyVerdict {
  reason: KiroKeyUnavailableReason;
  cause: string;
}

/** The text Secrets Manager gives for a secret that is scheduled for deletion. */
const SCHEDULED_FOR_DELETION = /\bwas marked for deletion\b/i;

/**
 * The one rule that tells "no usable key" from "could not be read", or the key when the read gave
 * one. A wrong `no_key` closes the record of a session that lives on in Kiro (DL-19), so only
 * what is known to mean "no key" counts as one. Anything else is `unreadable`, including every
 * error that this function does not know.
 *
 * `no_key` is exactly these:
 * - `ResourceNotFoundException`: the secret does not exist, or has no current value.
 * - `InvalidRequestException` whose message says the secret is marked for deletion. The same class
 *   has other causes (rotation, a secret that another service manages): they are `unreadable`. The
 *   message and not `DescribeSecret` tells them apart, because the bridge's role holds only
 *   `GetSecretValue` for the key secrets (packages/cdk), and a message that changes ends as `unreadable`.
 * - A value that is an empty string, or that has neither a string nor binary data.
 *
 * Not `no_key`: a binary-only value (the sign-in never stores one, so a person put it there and may
 * fix it), throttling, access denied (a missing secret may also answer this when the role cannot
 * read the name), a KMS failure, a network error, a timeout, and a login id that is absent, empty or
 * not a user id (that says the record is wrong, not that the login has no key).
 */
export function judgeKeyRead(read: KeyRead): KeyVerdict | { key: string } {
  switch (read.kind) {
    case "no_login":
      return { reason: "unreadable", cause: "no_login" };
    case "read": {
      const { SecretString, SecretBinary } = read.secret;
      if (SecretString) {
        return { key: SecretString };
      }
      if (SecretString === "" || SecretBinary === undefined) {
        return { reason: "no_key", cause: "EmptySecret" };
      }
      return { reason: "unreadable", cause: "BinarySecret" };
    }
    case "failed": {
      const { error } = read;
      if (error instanceof ResourceNotFoundException) {
        return { reason: "no_key", cause: "ResourceNotFoundException" };
      }
      if (error instanceof InvalidRequestException) {
        return SCHEDULED_FOR_DELETION.test(error.message)
          ? { reason: "no_key", cause: "ScheduledForDeletion" }
          : { reason: "unreadable", cause: "InvalidRequestException" };
      }
      // The name only: an error's text could quote the request.
      return { reason: "unreadable", cause: error instanceof Error ? error.name : "unknown" };
    }
  }
}

/**
 * What every caller catches. The message is the same for both reasons, so what a person is told
 * does not depend on `reason`: only code that has to act on the difference reads it.
 */
export class KiroKeyUnavailableError extends Error {
  readonly reason: KiroKeyUnavailableReason;

  /** Without a reason the answer is `unreadable`, the one that closes nothing. */
  constructor(reason: KiroKeyUnavailableReason = "unreadable") {
    super(KIRO_KEY_UNAVAILABLE_MESSAGE);
    this.name = "KiroKeyUnavailableError";
    this.reason = reason;
  }
}

export class SecretsManagerKiroKeys implements KiroKeys {
  private readonly client: SecretsManagerClient;
  private readonly logger: Logger;

  constructor(deps: { client: SecretsManagerClient; logger: Logger }) {
    this.client = deps.client;
    this.logger = deps.logger;
  }

  async forLogin(userId: string | undefined): Promise<string> {
    const read = await this.read(userId);
    const verdict = judgeKeyRead(read);
    if ("key" in verdict) {
      return verdict.key;
    }
    // The login, the reason and the cause. Never the key, nor an error's text.
    this.logger.error("kiro_key_unavailable", { userId, ...verdict });
    throw new KiroKeyUnavailableError(verdict.reason);
  }

  private async read(userId: string | undefined): Promise<KeyRead> {
    let name: string;
    try {
      name = kiroKeySecretName(userId ?? "");
    } catch {
      return { kind: "no_login" };
    }
    try {
      return {
        kind: "read",
        secret: await this.client.send(new GetSecretValueCommand({ SecretId: name })),
      };
    } catch (error) {
      return { kind: "failed", error };
    }
  }
}
