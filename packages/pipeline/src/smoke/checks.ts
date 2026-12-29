/**
 * kiro-remote's smoke checks: what every deploy should show, from docs/deploy.md (the named outputs,
 * the managed-login domain and its branding, the Node 26 runtime, the Powertools configuration and
 * active tracing, the bridge's TZ, the Kiro API key that lives only in Secrets Manager) and the
 * README (the API's OpenAPI contract, the OAuth metadata, the root's redirect to the README, and
 * every other route refusing a call without a token). They run in the pipeline as the read-only smoke role, which cannot read session
 * data: no table item, no object, no log line, no secret value, no user (pipeline-stack.ts).
 *
 * Every AWS call goes through the package's read-only runner, so a check cannot change anything
 * even when its role could; `smoke-checks.test.ts` fails when a call is not in the smoke role.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  type AwsRunner,
  type CheckContext,
  changedWithin,
  describeStack,
  isHealthyStackStatus,
  isNotFound,
  type SmokeCheck,
  type StackInfo,
} from "@nikovirtala/deployment";
import { DNS_STACK_NAME, NOTIFY_TOPIC_NAME, REGION, SERVICE_STACK_NAME } from "../names.ts";

/** The outputs docs/deploy.md, "Find the resource identifiers you'll need", lists. */
export const REQUIRED_OUTPUTS = [
  "UserPoolId",
  "FacadeClientId",
  "ApiUrl",
  "ManagedLoginDomainUrl",
  "McpResourceIdentifier",
] as const;
/** The two the stack adds when a custom domain is configured. */
export const CUSTOM_DOMAIN_OUTPUTS = ["CustomDomainTarget", "CustomDomainHostedZoneId"] as const;

/** Where GET / redirects (ROOT_REDIRECT_URL in packages/api/src/facade.ts). */
export const ROOT_REDIRECT_URL = "https://github.com/nikovirtala/kiro-remote#readme";

/** The resource attribute the deploy stamps with the commit (packages/cdk, OTEL_RESOURCE_ATTRIBUTES). */
export const COMMIT_ATTRIBUTE = "vcs.ref.head.revision";

/**
 * The logical id of the alarm on failed launches and turns starts with the KiroRemote construct's id
 * and the alarm's own (FAILURE_ALARM_ID in packages/cdk/src/failure-alarm.ts, held to this by a test
 * in that package).
 */
export const FAILURE_ALARM_LOGICAL_PREFIX = "KiroRemoteKiroCliFailuresAlarm";

/** The kiro-cli version of the commit that is checked out, which is the one the pipeline deployed. */
export const KIRO_CLI_VERSION_FILE = resolve(
  import.meta.dirname,
  "..",
  "..",
  "..",
  "bridge",
  "kiro-cli.version",
);

const stack = (aws: AwsRunner): StackInfo | undefined => describeStack(aws, SERVICE_STACK_NAME);

/** The origin MCP clients use: the MCP resource identifier without its /mcp path. */
export function publicOrigin(s: StackInfo): string | undefined {
  const mcp = s.outputs.McpResourceIdentifier;
  return mcp ? new URL(mcp).origin : undefined;
}

interface FunctionConfig {
  readonly FunctionName: string;
  readonly Runtime?: string;
  readonly PackageType?: string;
  readonly TracingConfig?: { Mode?: string };
  readonly Environment?: { Variables?: Record<string, string> };
}

interface FailureAlarm {
  readonly AlarmArn?: string;
  readonly ActionsEnabled?: boolean;
  readonly AlarmActions?: string[];
  readonly AlarmDescription?: string;
  readonly StateValue?: string;
}

interface StackResource {
  readonly LogicalResourceId: string;
  readonly PhysicalResourceId?: string;
  readonly ResourceType: string;
}

/** Every resource of the service stack, as CloudFormation lists them. */
function stackResources(aws: AwsRunner): StackResource[] {
  const res = aws("cloudformation", "list-stack-resources", [
    "--stack-name",
    SERVICE_STACK_NAME,
  ]) as { StackResourceSummaries?: StackResource[] };
  return res.StackResourceSummaries ?? [];
}

/** The service's own functions (not the CDK trigger provider), with their configuration. */
function serviceFunctions(aws: AwsRunner): Array<{ logicalId: string; config: FunctionConfig }> {
  const res = aws("cloudformation", "list-stack-resources", [
    "--stack-name",
    SERVICE_STACK_NAME,
  ]) as {
    StackResourceSummaries?: Array<{
      LogicalResourceId: string;
      PhysicalResourceId?: string;
      ResourceType: string;
    }>;
  };
  return (res.StackResourceSummaries ?? [])
    .filter(
      (r) =>
        r.ResourceType === "AWS::Lambda::Function" &&
        r.LogicalResourceId.startsWith("KiroRemote") &&
        r.PhysicalResourceId,
    )
    .map((r) => ({
      logicalId: r.LogicalResourceId,
      config: aws("lambda", "get-function-configuration", [
        "--function-name",
        r.PhysicalResourceId as string,
      ]) as FunctionConfig,
    }));
}

/** Reads OTEL_RESOURCE_ATTRIBUTES (`k=v,k=v`, values percent-encoded). */
export function parseResourceAttributes(text: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of (text ?? "").split(",")) {
    const i = pair.indexOf("=");
    if (i > 0) out[pair.slice(0, i).trim()] = decodeURIComponent(pair.slice(i + 1).trim());
  }
  return out;
}

async function http(
  ctx: CheckContext,
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; json: unknown; challenge: string | null; location: string | null }> {
  const res = await ctx.fetch(url, {
    method: init.method ?? "GET",
    ...(init.headers ? { headers: init.headers } : {}),
    ...(init.body !== undefined ? { body: init.body } : {}),
    redirect: "manual",
    signal: AbortSignal.timeout(15_000),
  });
  let json: unknown;
  try {
    json = await res.json();
  } catch {
    json = undefined;
  }
  return {
    status: res.status,
    json,
    challenge: res.headers.get("www-authenticate"),
    location: res.headers.get("location"),
  };
}

/**
 * A request to /mcp in each protocol era, with no token. The 2025 era opens with `initialize`;
 * the 2026-07-28 era sends the version header, the method header and the `_meta` envelope on
 * every request, and one probe is a `tasks/get` that declares the Tasks extension. None carries a
 * credential, and none may be answered.
 */
export const UNAUTHENTICATED_MCP_PROBES: ReadonlyArray<{
  era: string;
  headers: Record<string, string>;
  body: string;
}> = [
  {
    era: "2025-06-18",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "kiro-remote-smoke", version: "0" },
      },
    }),
  },
  {
    era: "2026-07-28",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/list",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "kiro-remote-smoke", version: "0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  },
  {
    // The Tasks extension's methods are no exception: tasks/get with the extension declared and
    // a task id that names nothing is still a 401 before anything is read. Smoke cannot sign in,
    // so it cannot create a task; the live e2e harness covers the task flow.
    era: "2026-07-28, tasks/get",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tasks/get",
      "mcp-name": "kiro-remote-smoke",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tasks/get",
      params: {
        taskId: "kiro-remote-smoke",
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "kiro-remote-smoke", version: "0" },
          "io.modelcontextprotocol/clientCapabilities": {
            extensions: { "io.modelcontextprotocol/tasks": {} },
          },
        },
      },
    }),
  },
];

export const CHECKS: readonly SmokeCheck[] = [
  {
    task: "stack",
    name: "the stacks are healthy",
    run: ({ aws, add }) => {
      const s = stack(aws);
      add(
        "stack",
        `${SERVICE_STACK_NAME} is healthy`,
        s && isHealthyStackStatus(s.status) ? "PASS" : "FAIL",
        s?.status ?? `not found in ${REGION}`,
      );
      const dns = describeStack(aws, DNS_STACK_NAME);
      // The DNS stack is optional (DNS_ZONE_NAME): report it, and fail only a broken one.
      if (!dns)
        add("stack", `${DNS_STACK_NAME} is healthy`, "INFO", "not deployed (DNS_ZONE_NAME is off)");
      else
        add(
          "stack",
          `${DNS_STACK_NAME} is healthy`,
          isHealthyStackStatus(dns.status) ? "PASS" : "FAIL",
          dns.status,
        );
    },
  },
  {
    task: "outputs",
    name: "the named outputs",
    run: ({ aws, add }) => {
      const s = stack(aws);
      if (!s) return add("outputs", "the named outputs", "FAIL", "no stack");
      const missing = REQUIRED_OUTPUTS.filter((k) => !s.outputs[k]);
      add(
        "outputs",
        "the outputs docs/deploy.md names exist",
        missing.length === 0 ? "PASS" : "FAIL",
        missing.length === 0 ? REQUIRED_OUTPUTS.join(", ") : `missing ${missing.join(", ")}`,
      );
      const custom = CUSTOM_DOMAIN_OUTPUTS.filter((k) => s.outputs[k]);
      add(
        "outputs",
        "the custom domain outputs",
        custom.length === CUSTOM_DOMAIN_OUTPUTS.length
          ? "PASS"
          : custom.length === 0
            ? "INFO"
            : "FAIL",
        custom.length === 0 ? "no custom domain" : custom.join(", "),
      );
    },
  },
  {
    task: "auth",
    name: "the managed-login domain and its branding",
    run: ({ aws, add }) => {
      const s = stack(aws);
      const url = s?.outputs.ManagedLoginDomainUrl ?? "";
      add(
        "auth",
        "the managed-login domain is <prefix>.auth.<region>.amazoncognito.com",
        new RegExp(`^https://[a-z0-9-]+\\.auth\\.${REGION}\\.amazoncognito\\.com$`).test(url)
          ? "PASS"
          : "FAIL",
        url || "no ManagedLoginDomainUrl",
      );
      const pool = s?.outputs.UserPoolId;
      const client = s?.outputs.FacadeClientId;
      if (!pool || !client)
        return add(
          "auth",
          "the facade client has a branding style",
          "FAIL",
          "no user pool or client output",
        );
      try {
        const b = aws("cognito-idp", "describe-managed-login-branding-by-client", [
          "--user-pool-id",
          pool,
          "--client-id",
          client,
        ]) as { ManagedLoginBranding?: { ManagedLoginBrandingId?: string } };
        // Without one, Managed Login v2 shows "Login pages unavailable" (docs/deploy.md).
        add(
          "auth",
          "the facade client has a branding style",
          b.ManagedLoginBranding?.ManagedLoginBrandingId ? "PASS" : "FAIL",
          b.ManagedLoginBranding?.ManagedLoginBrandingId ? "present" : "none",
        );
      } catch (err) {
        if (!isNotFound(err)) throw err;
        add(
          "auth",
          "the facade client has a branding style",
          "FAIL",
          'none: the hosted login page would show "Login pages unavailable"',
        );
      }
    },
  },
  {
    task: "api",
    name: "the API's public routes",
    run: async (ctx) => {
      const s = stack(ctx.aws);
      const origin = s ? publicOrigin(s) : undefined;
      if (!s || !origin)
        return ctx.add("api", "the API's public routes", "FAIL", "no McpResourceIdentifier output");
      const openapi = await http(ctx, `${origin}/openapi.json`);
      const version = (openapi.json as { openapi?: unknown } | undefined)?.openapi;
      ctx.add(
        "api",
        "GET /openapi.json is the OpenAPI 3.1 contract",
        openapi.status === 200 && typeof version === "string" && version.startsWith("3.1")
          ? "PASS"
          : "FAIL",
        `HTTP ${openapi.status}${version ? `, openapi ${String(version)}` : ""}`,
      );
      const root = await http(ctx, `${origin}/`);
      ctx.add(
        "api",
        "GET / redirects to the README",
        root.status === 301 && root.location === ROOT_REDIRECT_URL ? "PASS" : "FAIL",
        `HTTP ${root.status}${root.location ? ` to ${root.location}` : ""}`,
      );
      const prm = await http(ctx, `${origin}/.well-known/oauth-protected-resource/mcp`);
      const resource = (prm.json as { resource?: unknown } | undefined)?.resource;
      ctx.add(
        "api",
        "the MCP resource metadata names the MCP resource",
        prm.status === 200 && resource === s.outputs.McpResourceIdentifier ? "PASS" : "FAIL",
        `HTTP ${prm.status}`,
      );
      const as = await http(ctx, `${origin}/.well-known/oauth-authorization-server`);
      ctx.add(
        "api",
        "the OAuth authorization server metadata is served",
        as.status === 200 && (as.json as { issuer?: unknown } | undefined)?.issuer === origin
          ? "PASS"
          : "FAIL",
        `HTTP ${as.status}`,
      );
      // The connect page belongs to a sign-in. Without one it answers (the function is up and its
      // route is there) and offers nothing.
      const connect = await http(ctx, `${origin}/oauth/connect`);
      ctx.add(
        "api",
        "GET /oauth/connect without a sign-in is refused",
        connect.status === 400 ? "PASS" : "FAIL",
        `HTTP ${connect.status}`,
      );
      for (const path of ["/v1/sessions", "/mcp"]) {
        const r = await http(ctx, `${origin}${path}`);
        ctx.add(
          "api",
          `GET ${path} without a token is refused`,
          r.status === 401 ? "PASS" : "FAIL",
          `HTTP ${r.status}`,
        );
      }
      // /mcp never answers without a token, in either protocol era: a 401 whose challenge
      // names the protected resource metadata, so a client can find where to sign in. Smoke
      // cannot sign in, so it cannot list the skills; the live e2e harness does.
      for (const probe of UNAUTHENTICATED_MCP_PROBES) {
        const r = await http(ctx, `${origin}/mcp`, {
          method: "POST",
          headers: probe.headers,
          body: probe.body,
        });
        const challenged = r.challenge?.includes("resource_metadata=") === true;
        ctx.add(
          "api",
          `POST /mcp (${probe.era}) without a token is refused with a resource_metadata challenge`,
          r.status === 401 && challenged ? "PASS" : "FAIL",
          `HTTP ${r.status}${challenged ? "" : ", no resource_metadata challenge"}`,
        );
      }
      // The default endpoint serves the same API (docs/deploy.md, Option A).
      const direct = await http(ctx, `${s.outputs.ApiUrl}/openapi.json`);
      ctx.add(
        "api",
        "the default execute-api endpoint answers",
        direct.status === 200 ? "PASS" : "FAIL",
        `HTTP ${direct.status}`,
      );
    },
  },
  {
    task: "functions",
    name: "the functions' runtime, tracing and Powertools",
    run: ({ aws, add }) => {
      const fns = serviceFunctions(aws);
      if (fns.length === 0)
        return add("functions", "the service's functions exist", "FAIL", "none in the stack");
      add("functions", "the service's functions exist", "PASS", `${fns.length} function(s)`);
      for (const { logicalId, config } of fns) {
        const env = config.Environment?.Variables ?? {};
        const problems: string[] = [];
        if (config.TracingConfig?.Mode !== "Active")
          problems.push(`tracing ${config.TracingConfig?.Mode ?? "off"}`);
        if (!env.POWERTOOLS_SERVICE_NAME) problems.push("no POWERTOOLS_SERVICE_NAME");
        if (config.PackageType === "Image") {
          // The image's TZ is :/etc/localtime, which the Logger cannot resolve (docs/deploy.md, Observability).
          if (env.TZ !== "UTC") problems.push(`TZ ${env.TZ ?? "unset"}`);
        } else if (config.Runtime !== "nodejs26.x")
          problems.push(`runtime ${config.Runtime ?? "?"}`);
        add(
          "functions",
          `${logicalId}: Node 26 or the bridge image, active tracing, Powertools`,
          problems.length === 0 ? "PASS" : "FAIL",
          problems.join(", "),
        );
      }
    },
  },
  {
    task: "secrets",
    name: "no function holds a Kiro API key",
    run: ({ aws, add }) => {
      // Each login's key is a secret named after its user id, entered on the connect page. Which
      // logins have one is not known here, and none is a healthy deploy too.
      const plain = serviceFunctions(aws)
        .filter((f) => f.config.Environment?.Variables?.KIRO_API_KEY !== undefined)
        .map((f) => f.logicalId);
      add(
        "secrets",
        "no function has a Kiro API key as a plain variable",
        plain.length === 0 ? "PASS" : "FAIL",
        plain.join(", "),
      );
    },
  },
  {
    task: "provenance",
    name: "the functions carry the deployed commit",
    run: ({ aws, add }) => {
      const want = process.env.DEPLOY_COMMIT;
      for (const { logicalId, config } of serviceFunctions(aws)) {
        const attrs = parseResourceAttributes(
          config.Environment?.Variables?.OTEL_RESOURCE_ATTRIBUTES,
        );
        const got = attrs[COMMIT_ATTRIBUTE];
        const ok =
          got !== undefined && /^[0-9a-f]{40}$/.test(got) && (want === undefined || got === want);
        add(
          "provenance",
          `${logicalId}: OTEL_RESOURCE_ATTRIBUTES names the deployed commit`,
          ok ? "PASS" : "FAIL",
          got
            ? `${got.slice(0, 12)}${want && got !== want ? `, deployed ${want.slice(0, 12)}` : ""}`
            : "no vcs.ref.head.revision",
        );
      }
    },
  },
  {
    task: "queued-prompts",
    name: "the bridge functions can start a queued prompt",
    run: ({ aws, add }) => {
      // The settle of a turn (the consumer, and the catch-up that finishes a detached turn) sends the
      // next queued prompt to the command queue, so both need its URL (docs/deploy.md).
      const fns = serviceFunctions(aws).filter((f) =>
        /BridgeConsumerFn|CatchUpFn/.test(f.logicalId),
      );
      if (fns.length === 0)
        return add(
          "queued-prompts",
          "the bridge consumer and catch-up functions exist",
          "FAIL",
          "none in the stack",
        );
      for (const { logicalId, config } of fns) {
        const url = config.Environment?.Variables?.COMMAND_QUEUE_URL;
        add(
          "queued-prompts",
          `${logicalId}: COMMAND_QUEUE_URL is set`,
          url ? "PASS" : "FAIL",
          url ? "" : "unset",
        );
      }
    },
  },
  {
    task: "queues",
    name: "the GitHub dead-letter queue",
    run: ({ aws, add }) => {
      const res = aws("cloudformation", "list-stack-resources", [
        "--stack-name",
        SERVICE_STACK_NAME,
      ]) as {
        StackResourceSummaries?: Array<{
          LogicalResourceId: string;
          PhysicalResourceId?: string;
          ResourceType: string;
        }>;
      };
      const dlq = (res.StackResourceSummaries ?? []).find(
        (r) =>
          r.ResourceType === "AWS::SQS::Queue" &&
          r.LogicalResourceId.startsWith("KiroRemoteGithubDlq"),
      );
      if (!dlq?.PhysicalResourceId)
        return add(
          "queues",
          "the GitHub dead-letter queue",
          "INFO",
          "no GitHub wake in this stack",
        );
      // Waits (docs/github.md): the API asks the GitHub consumer to read an awaited PR through
      // this queue, so it must name it. Without it every wait would answer 501.
      const queue = (res.StackResourceSummaries ?? []).find(
        (r) =>
          r.ResourceType === "AWS::SQS::Queue" &&
          r.LogicalResourceId.startsWith("KiroRemoteGithubQueue"),
      );
      const apiFn = serviceFunctions(aws).find((f) => f.logicalId.startsWith("KiroRemoteApiFn"));
      if (queue?.PhysicalResourceId) {
        const named =
          apiFn?.config.Environment?.Variables?.GITHUB_QUEUE_URL === queue.PhysicalResourceId;
        add(
          "queues",
          "the API names the GitHub queue (waits for pull requests)",
          named ? "PASS" : "FAIL",
          named ? "" : "GITHUB_QUEUE_URL is not the GitHub queue",
        );
      }
      const a = aws("sqs", "get-queue-attributes", [
        "--queue-url",
        dlq.PhysicalResourceId,
        "--attribute-names",
        "ApproximateNumberOfMessages",
      ]) as { Attributes?: { ApproximateNumberOfMessages?: string } };
      // A message there is a webhook delivery that failed earlier: a finding, not a broken deploy.
      add(
        "queues",
        "the GitHub dead-letter queue",
        "INFO",
        `${a.Attributes?.ApproximateNumberOfMessages ?? "?"} message(s)`,
      );
    },
  },
  {
    task: "sweep",
    name: "the GitHub sweep's schedule and its runs",
    run: ({ aws, add }) => {
      const resources = stackResources(aws);
      const hasGithub = resources.some(
        (r) =>
          r.ResourceType === "AWS::SQS::Queue" &&
          r.LogicalResourceId.startsWith("KiroRemoteGithubQueue"),
      );
      if (!hasGithub)
        return add("sweep", "the GitHub sweep", "INFO", "no GitHub wake in this stack");
      const fn = resources.find(
        (r) =>
          r.ResourceType === "AWS::Lambda::Function" &&
          r.LogicalResourceId.startsWith("KiroRemoteGithubSweepFn") &&
          r.PhysicalResourceId,
      );
      const rule = resources.find(
        (r) =>
          r.ResourceType === "AWS::Events::Rule" &&
          r.LogicalResourceId.startsWith("KiroRemoteGithubSweepSchedule") &&
          r.PhysicalResourceId,
      );
      if (!fn?.PhysicalResourceId || !rule?.PhysicalResourceId)
        return add(
          "sweep",
          "the sweep function and its schedule exist",
          "FAIL",
          `${fn ? "" : "no function"}${!fn && !rule ? ", " : ""}${rule ? "" : "no schedule"}`,
        );
      add("sweep", "the sweep function and its schedule exist", "PASS");

      const described = aws("events", "describe-rule", ["--name", rule.PhysicalResourceId]) as {
        State?: string;
        ScheduleExpression?: string;
      };
      const interval = /^rate\((\d+) minutes?\)$/.exec(described.ScheduleExpression ?? "");
      add(
        "sweep",
        "the schedule is enabled and runs at a fixed rate",
        described.State === "ENABLED" && interval ? "PASS" : "FAIL",
        `${described.ScheduleExpression ?? "no expression"}, ${described.State ?? "no state"}`,
      );
      const minutes = interval ? Number(interval[1]) : 15;

      const config = aws("lambda", "get-function-configuration", [
        "--function-name",
        fn.PhysicalResourceId,
      ]) as { FunctionArn?: string };
      const targets = aws("events", "list-targets-by-rule", [
        "--rule",
        rule.PhysicalResourceId,
      ]) as { Targets?: Array<{ Arn?: string }> };
      const targeted =
        config.FunctionArn !== undefined &&
        (targets.Targets ?? []).some((t) => t.Arn === config.FunctionArn);
      add(
        "sweep",
        "the schedule targets the sweep function",
        targeted ? "PASS" : "FAIL",
        targeted ? "" : "the function is not one of its targets",
      );

      // The function ran within two intervals. Counts only: no log line is read.
      const end = Date.now();
      const windowMinutes = 2 * minutes;
      const stats = aws("cloudwatch", "get-metric-statistics", [
        "--namespace",
        "AWS/Lambda",
        "--metric-name",
        "Invocations",
        "--dimensions",
        `Name=FunctionName,Value=${fn.PhysicalResourceId}`,
        "--start-time",
        new Date(end - windowMinutes * 60_000).toISOString(),
        "--end-time",
        new Date(end).toISOString(),
        "--period",
        String(windowMinutes * 60),
        "--statistics",
        "Sum",
      ]) as { Datapoints?: Array<{ Sum?: number }> };
      const runs = (stats.Datapoints ?? []).reduce((n, d) => n + (d.Sum ?? 0), 0);
      if (runs > 0)
        return add(
          "sweep",
          `the sweep ran within two intervals (${windowMinutes} minutes)`,
          "PASS",
          `${runs} invocation(s)`,
        );
      // A schedule that has not fired yet on the day it is first deployed is not a failure.
      const fresh = changedWithin(aws, fn.PhysicalResourceId, windowMinutes);
      add(
        "sweep",
        `the sweep ran within two intervals (${windowMinutes} minutes)`,
        fresh ? "INFO" : "FAIL",
        fresh ? "not run yet: the function changed within two intervals" : "no invocation",
      );
    },
  },
  {
    task: "failure-alarm",
    name: "the alarm on failed launches and turns names the kiro-cli version and tells the pipeline's topic",
    run: ({ aws, add }) => {
      const alarm = stackResources(aws).find(
        (r) =>
          r.ResourceType === "AWS::CloudWatch::Alarm" &&
          r.LogicalResourceId.startsWith(FAILURE_ALARM_LOGICAL_PREFIX) &&
          r.PhysicalResourceId,
      );
      if (!alarm?.PhysicalResourceId)
        return add("failure-alarm", "the alarm exists", "FAIL", "none in the stack");
      add("failure-alarm", "the alarm exists", "PASS");

      let described: { MetricAlarms?: FailureAlarm[] } | undefined;
      try {
        described = aws("cloudwatch", "describe-alarms", [
          "--alarm-names",
          alarm.PhysicalResourceId,
        ]) as { MetricAlarms?: FailureAlarm[] } | undefined;
      } catch (err) {
        // The smoke role is part of the pipeline stack, which is deployed by hand: a merge before
        // that deploy must not fail the run, roll back and freeze the pipeline for a role that
        // lacks one read. The alarm is then not checked, and the run says so.
        if (/AccessDenied|not authorized/i.test(String(err)))
          return add(
            "failure-alarm",
            "the alarm's actions and description",
            "INFO",
            "the smoke role may not read alarms yet: deploy the pipeline stack (docs/pipeline.md, the failure alarm)",
          );
        throw err;
      }
      const found = described?.MetricAlarms?.[0];
      if (!found)
        return add("failure-alarm", "the alarm can be read", "FAIL", "describe-alarms found none");

      add(
        "failure-alarm",
        "the alarm's actions are enabled",
        found.ActionsEnabled === true ? "PASS" : "FAIL",
      );
      // The topic is the pipeline's, in the alarm's own account: its ARN is the name deploy.toml holds.
      const account = found.AlarmArn?.split(":")[4] ?? "";
      const topic = `arn:aws:sns:${REGION}:${account}:${NOTIFY_TOPIC_NAME}`;
      add(
        "failure-alarm",
        "the alarm tells the pipeline's topic",
        account !== "" && (found.AlarmActions ?? []).includes(topic) ? "PASS" : "FAIL",
        (found.AlarmActions ?? []).includes(topic) ? "" : "its actions do not hold the topic",
      );
      const version = readFileSync(KIRO_CLI_VERSION_FILE, "utf8").trim();
      add(
        "failure-alarm",
        "the alarm's description names the kiro-cli version of the deployed commit",
        (found.AlarmDescription ?? "").includes(`Deployed kiro-cli version: ${version}.`)
          ? "PASS"
          : "FAIL",
        `the commit has ${version}`,
      );
      // A finding, not a verdict: failures right now are what the mail is for.
      add("failure-alarm", "the alarm's state", "INFO", found.StateValue ?? "unknown");
    },
  },
  {
    task: "reconcile",
    name: "the reconcile schedule that closes sessions deleted outside kiro-remote",
    run: ({ aws, add }) => {
      const resources = stackResources(aws);
      const rule = resources.find(
        (r) =>
          r.ResourceType === "AWS::Events::Rule" &&
          r.LogicalResourceId.startsWith("KiroRemoteReconcileSchedule") &&
          r.PhysicalResourceId,
      );
      const queue = resources.find(
        (r) =>
          r.ResourceType === "AWS::SQS::Queue" &&
          r.LogicalResourceId.startsWith("KiroRemoteCommandQueue") &&
          r.PhysicalResourceId,
      );
      if (!rule?.PhysicalResourceId)
        return add("reconcile", "the reconcile schedule exists", "FAIL", "no schedule");
      add("reconcile", "the reconcile schedule exists", "PASS");

      const described = aws("events", "describe-rule", ["--name", rule.PhysicalResourceId]) as {
        State?: string;
        ScheduleExpression?: string;
      };
      add(
        "reconcile",
        "the schedule is enabled and runs at a fixed rate",
        described.State === "ENABLED" &&
          /^rate\(\d+ hours?\)$/.test(described.ScheduleExpression ?? "")
          ? "PASS"
          : "FAIL",
        `${described.ScheduleExpression ?? "no expression"}, ${described.State ?? "no state"}`,
      );

      // It sends to the command queue, whose name ends the target's ARN. Nothing is read from the queue.
      const queueName = queue?.PhysicalResourceId?.split("/").pop();
      const targets = aws("events", "list-targets-by-rule", [
        "--rule",
        rule.PhysicalResourceId,
      ]) as { Targets?: Array<{ Arn?: string }> };
      const targeted =
        queueName !== undefined &&
        (targets.Targets ?? []).some((t) => t.Arn?.endsWith(`:${queueName}`));
      add(
        "reconcile",
        "the schedule sends to the command queue",
        targeted ? "PASS" : "FAIL",
        targeted ? "" : "the command queue is not one of its targets",
      );
    },
  },
];
