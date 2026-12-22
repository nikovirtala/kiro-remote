/**
 * The Kiro API key of a login, read from Secrets Manager for every command.
 *
 * A session runs only with the key of the login that launched it. When that key cannot be read,
 * for whatever reason, the answer is {@link KiroKeyUnavailableError} and never another key.
 * Nothing is kept: a key that was replaced or deleted applies to the next command. A key is put
 * into the engine's environment and nowhere else, and is never logged.
 */

import { GetSecretValueCommand, type SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { kiroKeySecretName } from "@nikovirtala/kiro-remote-core";
import type { Logger } from "./logger.ts";

/** Reads the key of one login. */
export interface KiroKeys {
  /** Throws {@link KiroKeyUnavailableError} when the key cannot be read. */
  forLogin(userId: string | undefined): Promise<string>;
}

/** What a session's event log says, so that whoever reads it knows what to do. */
export const KIRO_KEY_UNAVAILABLE_MESSAGE =
  "no Kiro key could be read for this login. Connect the assistant to kiro-remote again: " +
  "the page after the sign-in asks for the key";

/** `rawType` of the event that says a launch or a turn had no key. */
export const KIRO_KEY_UNAVAILABLE = "kiro_key_unavailable";

export class KiroKeyUnavailableError extends Error {
  constructor() {
    super(KIRO_KEY_UNAVAILABLE_MESSAGE);
    this.name = "KiroKeyUnavailableError";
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
    let reason = "empty";
    try {
      const { SecretString } = await this.client.send(
        new GetSecretValueCommand({ SecretId: kiroKeySecretName(userId ?? "") }),
      );
      if (SecretString) {
        return SecretString;
      }
    } catch (err) {
      reason = err instanceof Error ? err.name : "unknown";
    }
    this.logger.error("kiro_key_unavailable", { userId, reason });
    throw new KiroKeyUnavailableError();
  }
}
