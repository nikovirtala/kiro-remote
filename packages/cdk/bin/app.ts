#!/usr/bin/env node
/**
 * CDK application entrypoint. A THIN consumer of the KiroRemote construct, run
 * as native TypeScript via Node 26 type stripping (cdk.json invokes
 * `node bin/app.ts` -- no ts-node, no compile step).
 *
 * Everything configurable is read from CDK context or the environment so
 * nothing is hardcoded to a region: the account/region flow from the standard
 * CDK_DEFAULT_* variables (Kiro sandboxes resolve to us-east-1 regardless).
 */

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { provenanceFromContext } from "@nikovirtala/deployment/cdk";
import { App } from "aws-cdk-lib";
import { Platform } from "aws-cdk-lib/aws-ecr-assets";
import { DockerImageCode } from "aws-cdk-lib/aws-lambda";
import { NOTIFY_TOPIC_NAME, REGION } from "../../pipeline/src/names.ts";
import { buildApiLambdaCode } from "../src/api-asset.ts";
import { BRIDGE_IMAGE_EXCLUDES, selectAppAssets } from "../src/app-assets.ts";
import { KiroRemoteDnsStack } from "../src/dns-stack.ts";
import { buildGithubLambdaCode } from "../src/github-asset.ts";
import { ignoredVersionNotice, readKiroCliVersion } from "../src/kiro-cli-version.ts";
import { applyAwsSolutionsChecks } from "../src/nag.ts";
import { KiroRemoteStack } from "../src/stack.ts";

const app = new App();

// The monorepo root, resolved relative to THIS file (packages/cdk/bin/app.ts).
// The bridge Dockerfile.lambda's build context MUST be the repo root because it
// COPYs package.json, pnpm-lock.yaml, pnpm-workspace.yaml, tsconfig.base.json
// and the workspace packages it installs and bundles.
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

const account = process.env.CDK_DEFAULT_ACCOUNT;
const region = process.env.CDK_DEFAULT_REGION;

// Deploy context is REQUIRED and has NO defaults here: a missing key fails the
// synth (and therefore deploy/diff) instead of silently becoming a placeholder
// that would overwrite a live stack. Synths and deploys go through
// scripts/deploy.sh (`pnpm synth` / `pnpm run deploy`), which passes every key
// from deploy.env.
const requiredContextKeys = ["publicBaseUrl", "cognitoDomainPrefix", "allowedRepos"];
const isBlank = (value: unknown): boolean =>
  value === undefined ||
  value === null ||
  (typeof value === "string" && value.trim() === "") ||
  (Array.isArray(value) && value.length === 0);
const missingContext = requiredContextKeys.filter((key) => isBlank(app.node.tryGetContext(key)));
if (missingContext.length > 0) {
  throw new Error(
    `missing required context: ${missingContext.join(", ")}. Deploy with ./scripts/deploy.sh ` +
      "(reads deploy.env), or pass every key with -c key=value.",
  );
}

// The canonical <host>: a custom domain or the API Gateway default domain.
const publicBaseUrl = app.node.tryGetContext("publicBaseUrl") as string;
const cognitoDomainPrefix = app.node.tryGetContext("cognitoDomainPrefix") as string;
// Comma-separated string from -c, or an array from a context file.
const allowedReposCtx = app.node.tryGetContext("allowedRepos") as string | string[];
const allowedRepos = Array.isArray(allowedReposCtx) ? allowedReposCtx : allowedReposCtx.split(",");

const env = account && region ? { account, region } : undefined;

// Real production assets. The kiro-cli version the bridge image is built from is the one line of
// packages/bridge/kiro-cli.version, read here and nowhere else in the app: an empty, missing or
// malformed file throws and fails the synth. No context key and no environment variable names it.
// The pipeline still passes `-c kiroCliVersion` while the old KIRO_CLI_VERSION setting is in SSM
// (a rollback to an older commit needs it), and a deploy.env may still set KIRO_CLI_VERSION: both
// are ignored, and the synth says so.
const fileVersion = readKiroCliVersion();
const ignored = ignoredVersionNotice(fileVersion, {
  context: app.node.tryGetContext("kiroCliVersion"),
  env: process.env.KIRO_CLI_VERSION,
});
if (ignored) process.stderr.write(`kiro-remote: ${ignored}\n`);

// `selectAppAssets` is a pure, unit-tested helper (src/app-assets.ts): it validates the version
// and only then invokes the asset factories.
const { kiroCliVersion, lambdaImage, apiLambdaCode } = selectAppAssets(
  { kiroCliVersion: fileVersion },
  {
    // Real Lambda bridge image from Dockerfile.lambda with the repo root as
    // build context (linux/arm64 for Graviton). Needs Docker: this runs at
    // synth time on the operator's machine, not in constrained CI/sandboxes.
    // Carries both the SQS consumer and caps-publisher handlers; the construct
    // selects which via each function's image CMD.
    buildLambdaImage: (version: string, cmd: string[]) =>
      DockerImageCode.fromImageAsset(repoRoot, {
        file: "packages/bridge/Dockerfile.lambda",
        platform: Platform.LINUX_ARM64,
        buildArgs: { KIRO_CLI_VERSION: version },
        cmd,
        // The build context is the repo root, which CONTAINS packages/cdk/cdk.out.
        // Exclude it (and node_modules / .api-bundle / .git) so CDK does not
        // recursively stage cdk.out into the asset -- that recursion overflows
        // the path length (ENAMETOOLONG). See BRIDGE_IMAGE_EXCLUDES.
        exclude: [...BRIDGE_IMAGE_EXCLUDES],
      }),
    // Real API Lambda asset (esbuild, in-process, no Docker).
    buildApiLambdaCode,
  },
);

// DNS stack (optional, deployed FIRST): a Route 53 PUBLIC hosted zone for the
// delegated subdomain. Enabled by passing `-c dnsZoneName=<zone>`. Deploy it,
// read its `NameServers` output, paste those NS at the parent DNS provider
// (Cloudflare) to delegate the subdomain, then deploy the app stack with
// `-c hostedZoneId=<HostedZoneId output>`. Omitted => single-stack synth is
// unchanged.
const dnsZoneName = app.node.tryGetContext("dnsZoneName") as string | undefined;
if (dnsZoneName) {
  new KiroRemoteDnsStack(app, "KiroRemoteDnsStack", {
    ...(env ? { env } : {}),
    zoneName: dnsZoneName,
  });
}

// Optional API Gateway v2 custom domain. Enabled by passing
// `-c customDomainName=<host>`. DNS modes:
//   - Route 53 (recommended): also pass `-c hostedZoneId=<id>` (the HostedZoneId
//     output of KiroRemoteDnsStack, set AFTER that stack is deployed and the
//     subdomain delegated). The cert is validated against the zone and alias
//     A/AAAA records are created in it -- no manual DNS.
//   - Zone-less manual CNAME (fallback): omit hostedZoneId. A DNS-validated cert
//     is created with no hosted zone and the operator adds the CNAMEs by hand.
//   - Import an existing cert instead with `-c certificateArn=<arn>`.
// Omitted => default execute-api domain only, so synth without it is unchanged.
const customDomainName = app.node.tryGetContext("customDomainName") as string | undefined;
const certificateArn = app.node.tryGetContext("certificateArn") as string | undefined;
const hostedZoneId = app.node.tryGetContext("hostedZoneId") as string | undefined;
// The hosted zone's name defaults to the delegated zone (dnsZoneName) when set,
// else the custom host itself (the scoped subdomain is its own zone apex).
const zoneName =
  (app.node.tryGetContext("hostedZoneName") as string | undefined) ??
  dnsZoneName ??
  customDomainName;
const customDomain = customDomainName
  ? {
      domainName: customDomainName,
      ...(certificateArn ? { certificateArn } : {}),
      ...(hostedZoneId && zoneName ? { hostedZoneId, zoneName } : {}),
    }
  : undefined;

const sesFromEmail = app.node.tryGetContext("sesFromEmail") as string | undefined;
const sesVerifiedDomain = app.node.tryGetContext("sesVerifiedDomain") as string | undefined;

// Optional GitHub feature: `-c githubAppSecretArn=<arn>` turns it on (docs/github.md).
// Without it nothing GitHub-related is created.
const githubAppSecretArn = app.node.tryGetContext("githubAppSecretArn") as string | undefined;
const list = (key: string): string[] =>
  String(app.node.tryGetContext(key) ?? "")
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
const githubPrTrailer = app.node.tryGetContext("githubPrTrailer") as "on" | "off" | undefined;
const githubAutoCloseOnMerge = app.node.tryGetContext("githubAutoCloseOnMerge") as
  | "off"
  | "after_turn"
  | undefined;
const githubWakeOnBehind = app.node.tryGetContext("githubWakeOnBehind") as "off" | "on" | undefined;
const github = githubAppSecretArn
  ? {
      githubAppSecretArn,
      githubTrustedLogins: list("githubTrustedLogins"),
      githubAgentLogins: list("githubAgentLogins"),
      ...(githubPrTrailer ? { githubPrTrailer } : {}),
      ...(githubAutoCloseOnMerge ? { githubAutoCloseOnMerge } : {}),
      ...(githubWakeOnBehind ? { githubWakeOnBehind } : {}),
      githubWebhookCode: buildGithubLambdaCode("webhook"),
      githubConsumerCode: buildGithubLambdaCode("consumer"),
      githubSweepCode: buildGithubLambdaCode("sweep"),
    }
  : {};

// The deploy pipeline (@nikovirtala/deployment) passes the commit, the repository URL and the
// environment as context; a synth or a deploy.sh deploy without them stamps nothing.
const provenance = provenanceFromContext(app.node);

// The alarm on failed launches and turns tells the pipeline's topic, whose name and region
// (names.ts, deploy.toml) are fixed. Only a deploy of the pipeline, which stamps the provenance, has
// that topic: a deploy by hand, or one by someone who has no pipeline, gets the alarm without an
// action. An alarm tells a topic of its own region only.
const failureAlarmTopicArn =
  provenance && account && region === REGION
    ? `arn:aws:sns:${REGION}:${account}:${NOTIFY_TOPIC_NAME}`
    : undefined;

new KiroRemoteStack(app, "KiroRemoteStack", {
  ...(env ? { env } : {}),
  kiroRemote: {
    publicBaseUrl,
    cognitoDomainPrefix,
    allowedRepos,
    // Kiro IDE / CLI sign in with their own CIMD document, https://kiro.dev/oauth/client-metadata.json.
    cimdAllowedHosts: ["kiro.dev"],
    ...(sesFromEmail ? { sesFromEmail } : {}),
    ...(sesVerifiedDomain ? { sesVerifiedDomain } : {}),
    ...(kiroCliVersion ? { kiroCliVersion } : {}),
    ...(lambdaImage ? { lambdaImage } : {}),
    ...(apiLambdaCode ? { apiLambdaCode } : {}),
    ...(customDomain ? { customDomain } : {}),
    ...(provenance ? { provenance } : {}),
    ...(failureAlarmTopicArn ? { failureAlarmTopicArn } : {}),
    ...github,
  },
});

// AwsSolutions checks run on the whole app at synth time.
applyAwsSolutionsChecks(app);

app.synth();
