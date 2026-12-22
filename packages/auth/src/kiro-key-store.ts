/**
 * Where the connect page puts a login's Kiro API key. The port can store a key and say whether
 * there is one. It cannot read one, and neither can the role of the function that uses it.
 */

import {
  CreateSecretCommand,
  DescribeSecretCommand,
  PutSecretValueCommand,
  RestoreSecretCommand,
  type SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import { kiroKeySecretName } from "@nikovirtala/kiro-remote-core";

/** Whether a login has a key, and since when. */
export type KiroKeyStatus = { stored: false } | { stored: true; since: Date | null };

export interface KiroKeyStore {
  status(userId: string): Promise<KiroKeyStatus>;
  /** Store `key` for the login, in place of the one it may have. Throws {@link KiroKeyStoreError}. */
  store(userId: string, key: string): Promise<void>;
}

/** The key was not stored. */
export class KiroKeyStoreError extends Error {
  /** A deleted secret was restored before the failure, so the key it held is active again. */
  readonly oldKeyRestored: boolean;
  constructor(oldKeyRestored: boolean, cause: unknown) {
    // The name only: an SDK message could quote the request.
    super(`storing the Kiro key failed: ${cause instanceof Error ? cause.name : "unknown"}`);
    this.name = "KiroKeyStoreError";
    this.oldKeyRestored = oldKeyRestored;
  }
}

/** Real adapter: one secret per login, named after its user id. */
export class SecretsManagerKiroKeyStore implements KiroKeyStore {
  private readonly client: SecretsManagerClient;

  constructor(client: SecretsManagerClient) {
    this.client = client;
  }

  private async describe(name: string) {
    try {
      const secret = await this.client.send(new DescribeSecretCommand({ SecretId: name }));
      return { deleted: secret.DeletedDate !== undefined, since: secret.LastChangedDate ?? null };
    } catch (err) {
      if ((err as { name?: string }).name === "ResourceNotFoundException") {
        return null;
      }
      throw err;
    }
  }

  async status(userId: string): Promise<KiroKeyStatus> {
    const secret = await this.describe(kiroKeySecretName(userId));
    return secret && !secret.deleted ? { stored: true, since: secret.since } : { stored: false };
  }

  async store(userId: string, key: string): Promise<void> {
    const name = kiroKeySecretName(userId);
    let restored = false;
    try {
      const secret = await this.describe(name);
      if (!secret) {
        await this.client.send(
          new CreateSecretCommand({
            Name: name,
            SecretString: key,
            Description: "Kiro API key of one kiro-remote login (the name ends with its user id)",
          }),
        );
        return;
      }
      if (secret.deleted) {
        // A deleted secret keeps its name for up to 30 days and takes no new value in that time.
        await this.client.send(new RestoreSecretCommand({ SecretId: name }));
        restored = true;
      }
      await this.client.send(new PutSecretValueCommand({ SecretId: name, SecretString: key }));
    } catch (err) {
      throw new KiroKeyStoreError(restored, err);
    }
  }
}
