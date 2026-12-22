/** Shared wiring for the three GitHub Lambda handlers, built once per container from the function env. */

import { SecretsProvider } from "@aws-lambda-powertools/parameters/secrets";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { S3Client } from "@aws-sdk/client-s3";
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { SQSClient } from "@aws-sdk/client-sqs";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import {
  GITHUB_CHECKS_DEBOUNCE_MS,
  parseAutoCloseOnMerge,
  Repository,
  SqsCommandQueue,
  SqsGithubQueue,
} from "@nikovirtala/kiro-remote-core";
import {
  type AppCredentials,
  GithubClient,
  parseAppSecret,
  type RateLimit,
} from "../app-client.ts";
import type { ConsumerConfig } from "../consumer.ts";
import { traced } from "../tracer.ts";

const SECRET_TTL_SECONDS = 5 * 60;

/**
 * The GitHub App Kiro's agent acts through. Its PR comments are posted as the
 * user with `performed_via_github_app.slug` set to this (seen in a live run).
 */
export const KIRO_AGENT_APP_SLUGS: readonly string[] = ["kiro-agent"];

function required(env: NodeJS.ProcessEnv, name: string): string {
  const v = env[name];
  if (!v) {
    throw new Error(`missing required environment variable: ${name}`);
  }
  return v;
}

export function splitList(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** The consumer's policy, from env. */
export function consumerConfigFromEnv(env: NodeJS.ProcessEnv = process.env): ConsumerConfig {
  return {
    trustedLogins: splitList(env.GITHUB_TRUSTED_LOGINS),
    agentLogins: splitList(env.GITHUB_AGENT_LOGINS),
    agentApps: KIRO_AGENT_APP_SLUGS,
    autoCloseOnMerge: parseAutoCloseOnMerge(env.GITHUB_AUTO_CLOSE_ON_MERGE),
    checksDebounceMs: GITHUB_CHECKS_DEBOUNCE_MS,
    conflictDebounceMs: GITHUB_CHECKS_DEBOUNCE_MS,
    // Tries at 0 s, 40 s and 120 s after the base moved, then give up.
    conflictRecheckDelaysSec: [40, 80],
    wakeOnBehind: env.GITHUB_WAKE_ON_BEHIND === "on",
    allowedRepos: splitList(env.ALLOWED_REPOS),
    requireTrailer: env.GITHUB_PR_TRAILER !== "off",
  };
}

/** Reads the App secret via Powertools Parameters, cached for a few minutes (so a rotation is picked up). */
export function secretLoader(env: NodeJS.ProcessEnv, sm?: SecretsManagerClient) {
  const provider = new SecretsProvider({
    awsSdkV3Client: sm ?? traced(new SecretsManagerClient({})),
  });
  const arn = required(env, "GITHUB_APP_SECRET_ARN");
  return async (): Promise<AppCredentials> => {
    const secret = await provider.get(arn, { maxAge: SECRET_TTL_SECONDS });
    if (typeof secret !== "string" || !secret) {
      throw new Error("GitHub App secret has no SecretString");
    }
    return parseAppSecret(secret);
  };
}

export function buildRepository(env: NodeJS.ProcessEnv): Repository {
  return new Repository({
    ddb: DynamoDBDocumentClient.from(traced(new DynamoDBClient({}))),
    s3: traced(new S3Client({})),
    tableName: required(env, "TABLE_NAME"),
    bucketName: required(env, "BUCKET_NAME"),
  });
}

export function buildQueues(env: NodeJS.ProcessEnv) {
  const sqs = traced(new SQSClient({}));
  return {
    githubQueue: new SqsGithubQueue({ sqs, queueUrl: required(env, "GITHUB_QUEUE_URL") }),
    commandQueue: env.COMMAND_QUEUE_URL
      ? new SqsCommandQueue({ sqs, queueUrl: env.COMMAND_QUEUE_URL })
      : undefined,
  };
}

/** A GithubClient built lazily from the (cached) secret; recreated when the secret changes. */
export function lazyClient(load: () => Promise<AppCredentials>) {
  let current: { key: string; client: GithubClient } | null = null;
  return async (): Promise<GithubClient> => {
    const creds = await load();
    const key = `${creds.appId}:${creds.privateKey.length}`;
    if (!current || current.key !== key) {
      current = { key, client: new GithubClient({ credentials: creds }) };
    }
    return current.client;
  };
}

/** Defer-calling proxy so handlers can pass a client without awaiting the secret at import time. */
export function deferredClient(
  get: () => Promise<GithubClient>,
): Pick<
  GithubClient,
  "getPull" | "listReviewComments" | "listAppDeliveries" | "redeliver" | "latestMergedPull"
> & { rateLimit: () => RateLimit | null } {
  let last: GithubClient | null = null;
  const client = async (): Promise<GithubClient> => {
    last = await get();
    return last;
  };
  return {
    // What the last call through this proxy left of GitHub's rate limit.
    rateLimit: () => last?.rateLimit() ?? null,
    getPull: async (...a) => (await client()).getPull(...a),
    latestMergedPull: async (...a) => (await client()).latestMergedPull(...a),
    listReviewComments: async (...a) => (await client()).listReviewComments(...a),
    listAppDeliveries: async (...a) => (await client()).listAppDeliveries(...a),
    redeliver: async (...a) => (await client()).redeliver(...a),
  };
}
