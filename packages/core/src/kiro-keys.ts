/**
 * Where a login's Kiro API key is kept: a secret named after the login's user id (the Cognito
 * `sub`, which a session stores as `createdBy`). The sign-in stores a key under this name and the
 * bridge reads it, so both take the name from here (docs/design/kiro-accounts.md).
 */

/** The start of every key secret's name. The IAM policies grant `<prefix>*`. */
export const KIRO_KEY_SECRET_PREFIX = "kiro-remote/kiro-api-key/";

/** The name of the secret that holds the Kiro API key of the login `userId`. */
export function kiroKeySecretName(userId: string): string {
  // The characters of a secret name, without the slash: a user id is one segment and cannot
  // address anything else. Cognito's are UUIDs.
  if (!/^[\w.@+=-]+$/.test(userId)) {
    throw new Error("not a user id");
  }
  return `${KIRO_KEY_SECRET_PREFIX}${userId}`;
}

/** Whether `value` looks like a Kiro API key. Only Kiro can tell whether it works. */
export function looksLikeKiroKey(value: string): boolean {
  return /^ksk_[\x21-\x7e]{8,1000}$/.test(value);
}
