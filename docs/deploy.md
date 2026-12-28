# Deploying the control plane

This guide deploys the single `KiroRemoteStack` into your AWS account with the
AWS CDK. When it finishes you will have a reachable REST API, an MCP endpoint, and
a running bridge.

## Prerequisites

- An AWS account and credentials configured for the AWS CLI / CDK (the stack is
  deployed into the account and region resolved from your environment).
- The pinned toolchain: Node **26.15.1** and pnpm **12.30.1** (see
  [`.mise.toml`](../.mise.toml)). With [mise](https://mise.jdx.dev):

  ```bash
  mise install
  ```

- A container runtime that can build a `linux/arm64` OCI image (Docker or a
  compatible builder). The bridge image
  ([`packages/bridge/Dockerfile.lambda`](../packages/bridge/Dockerfile.lambda)) is
  built as part of a production deploy. See [Building the bridge image](#building-the-bridge-image).
- A **Kiro API key** (`ksk_...`) from [app.kiro.dev](https://app.kiro.dev) →
  **API Keys**. The deploy does not need it: you enter it in the browser when you
  [connect an assistant](./users.md#4-connect-an-assistant-and-enter-the-kiro-key).

## 1. Install dependencies

From the repository root:

```bash
mise exec -- pnpm install
```

## 2. Build and sanity-check

TypeScript runs via Node type stripping, so `build` only type-checks; it does not
emit artifacts. The CDK unit tests synthesize the stack with test props and run
the cdk-nag checks, with no Docker and no AWS credentials:

```bash
mise exec -- pnpm build
mise exec -- pnpm --filter @nikovirtala/kiro-remote-cdk test
```

`pnpm synth` runs `./scripts/deploy.sh --synth`: a `cdk synth` with exactly the
settings a deploy would use (your `deploy.env`, region, and account checks). It
bundles the real API Lambda, stages the bridge image's Docker build context in
`cdk.out`, and runs the cdk-nag checks against the real asset constructs. It
needs AWS credentials but not Docker (the image is built at deploy), and it
deploys nothing. Set up `deploy.env` first (see
[Bootstrap and deploy](#5-bootstrap-and-deploy)).

The CDK app has **no defaults** for its deploy context. It refuses to synthesize
(so `cdk deploy`/`cdk diff` refuse to run) unless `publicBaseUrl`,
`cognitoDomainPrefix`, `allowedRepos` and `kiroCliVersion`
are all set. This stops a context-free `cdk deploy` from replacing a live stack
with placeholders.

### Lambda runtime: Node 26

The stack targets **Node 26** on every Lambda, matching the Node 26.15.1
toolchain pinned in [`.mise.toml`](../.mise.toml):

- The managed (zip) API and OAuth Lambdas run on the `nodejs26.x` managed
  runtime (`Runtime.NODEJS_26_X`).
- The bridge image
  ([`packages/bridge/Dockerfile.lambda`](../packages/bridge/Dockerfile.lambda))
  is built on the `public.ecr.aws/lambda/nodejs:26` Lambda base.

> The project uses the latest LTS Node.js, Node.js 26.

## 3. Choose your deploy context

The CDK app ([`packages/cdk/bin/app.ts`](../packages/cdk/bin/app.ts)) reads its
deploy context from `-c key=value` flags. Four keys are required:
`publicBaseUrl`, `cognitoDomainPrefix`, `allowedRepos` and `kiroCliVersion`. The rest are optional:

> **Real assets, `-c kiroCliVersion=<ver>` (required).** This flag drives BOTH
> real production assets: the bridge Dockerfile's `KIRO_CLI_VERSION` build arg
> has **no default**, so without a concrete version there is nothing to build
> the real image from. With it:
>
> - the app **builds the real bridge Lambda image locally** from
>   [`packages/bridge/Dockerfile.lambda`](../packages/bridge/Dockerfile.lambda)
>   via `DockerImageCode.fromImageAsset` with the repo root as the build
>   context, `platform: linux/arm64` (Graviton) and
>   `buildArgs: { KIRO_CLI_VERSION }`.
>   This **needs a working Docker/container runtime** on the machine running
>   `cdk deploy` (synth only stages the build context), and it builds
>   `linux/arm64`; and
> - the app **bundles the real API Lambda** (`src/lambda/entry.ts`) in-process
>   with esbuild and passes it as `apiLambdaCode`. The bundle is **headless, no
>   Docker** (esbuild is a workspace dev dependency).
>
> This repo's CDK app refuses to synthesize without it. The `KiroRemote`
> construct itself still falls back to a placeholder bridge image and an inline
> placeholder API Lambda when no real assets are passed; that is what the CDK
> unit tests use. The kiro-cli version is **operator-supplied** (`KIRO_CLI_VERSION`
> in `deploy.env`) and never hardcoded in the CDK code.
>
> The real bridge image build is the only step that needs Docker; run the
> deploy on a machine that has it (the API Lambda bundle itself runs anywhere
> esbuild does). A blank/empty `kiroCliVersion` is rejected with a clear error.
>
> Example real deploy (combining the version with this repo's custom-domain
> context):
>
> ```bash
> pnpm --filter @nikovirtala/kiro-remote-cdk deploy -- \
>   -c kiroCliVersion=3.8.0 \
>   -c publicBaseUrl=https://kiro-remote.nikovirtala.dev \
>   -c customDomainName=kiro-remote.nikovirtala.dev \
>   -c hostedZoneId=<HostedZoneId output>
> ```
>
> **CONFIG#CAPS caveat:** until the caps publisher first writes the
> `CONFIG#CAPS` item, `GET /capabilities` and `GET /models` return the
> empty-capabilities fallback. The publisher runs right after each deploy (a
> CDK Trigger) and then every 6 hours, so this resolves shortly after a fresh
> deploy.

| Context key           | Default                                 | Meaning                                                                                                                                                                                                                                                                                                                                                                                                      |
| --------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `publicBaseUrl`       | — (required)                            | The canonical `https://<host>` **without** a trailing slash. Use a custom domain fronting the HTTP API, or the API Gateway default domain `https://<api-id>.execute-api.<region>.amazonaws.com`. Used verbatim for the RFC 9728 PRM, the RFC 8414 AS-metadata issuer, the Cognito resource identifier (`<host>/mcp`), and the CIMD allow-list, so for a real deploy it **must** be the real, reachable host. |
| `sesFromEmail`        | — (Cognito default sender; synth warns) | SES sender for the user pool. Required in practice: invited users sign in with an emailed one-time code, which the default sender does not deliver. The address or its domain must be verified in SES in the stack region. `sesVerifiedDomain` optionally names a different verified domain.                                                                                                                 |
| `cognitoDomainPrefix` | — (required)                            | The Cognito managed-login domain prefix. The hosted UI is served from `<prefix>.auth.<region>.amazoncognito.com`.                                                                                                                                                                                                                                                                                            |
| `allowedRepos`        | — (required)                            | Comma-separated GitHub repo globs the bridge may launch sessions against. Launches outside this list are rejected with 403.                                                                                                                                                                                                                                                                                  |

Three more context keys drive the optional custom domain (unset in the CDK app;
`scripts/deploy.sh` defaults `customDomainName`/`dnsZoneName` to the scoped
subdomain `kiro-remote.nikovirtala.dev`):

| Context key        | Default                        | Meaning                                                                                                                                                                                                                                                                                                                                      |
| ------------------ | ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `customDomainName` | — (default execute-api domain) | The custom host fronting the HTTP API. When set, the stack creates (or imports) a regional ACM cert and an API Gateway v2 custom domain. See [Option B](#option-b--a-custom-domain-recommended).                                                                                                                                             |
| `dnsZoneName`      | — (no DNS stack)               | When set, `bin/app.ts` also synthesizes `KiroRemoteDnsStack`: a Route 53 **public hosted zone** for a delegated subdomain. Only needed for the automated Route 53 alternative; harmless otherwise (the zone is a separate stack you deploy or ignore). See [the Route 53 alternative](#automated-alternative--route-53-delegated-subdomain). |
| `hostedZoneId`     | — (zone-less manual CNAME)     | Id of a Route 53 public hosted zone owning `customDomainName` (typically the `HostedZoneId` output of `KiroRemoteDnsStack`). When set, the app stack validates the cert against that zone **and** creates the alias records in it — no manual DNS. Omit for the manual-Cloudflare path. Account-specific; set it in `deploy.env`.            |

> **About `publicBaseUrl` and the chicken-and-egg with the API Gateway default
> domain:** if you are not using a custom domain, the default domain only exists
> after the HTTP API is created. A common approach is to deploy once with any
> placeholder `PUBLIC_BASE_URL` to create the API, read the generated API Gateway domain,
> and then redeploy with `-c publicBaseUrl=https://<api-id>.execute-api.<region>.amazonaws.com`
> so the PRM/AS-metadata/CIMD values all match the real host. Using a custom
> domain avoids the second deploy. The two paths are laid out in full in
> [Pointing `publicBaseUrl` at the API](#pointing-publicbaseurl-at-the-api).

[`packages/cdk/cdk.json`](../packages/cdk/cdk.json) holds only CDK feature
flags, no deploy values. Set the values in a gitignored `deploy.env` at the repo
root and deploy with [`scripts/deploy.sh`](../scripts/deploy.sh), which maps each
`deploy.env` key to its `-c` flag (see [Bootstrap and deploy](#5-bootstrap-and-deploy)).
You can still pass `-c key=value` directly to the CDK CLI for one-off synths.

| `deploy.env` key             | Context key              |
| ---------------------------- | ------------------------ |
| `KIRO_CLI_VERSION`           | `kiroCliVersion`         |
| `PUBLIC_BASE_URL`            | `publicBaseUrl`          |
| `COGNITO_DOMAIN_PREFIX`      | `cognitoDomainPrefix`    |
| `ALLOWED_REPOS`              | `allowedRepos`           |
| `CUSTOM_DOMAIN_NAME`         | `customDomainName`       |
| `DNS_ZONE_NAME`              | `dnsZoneName`            |
| `HOSTED_ZONE_ID`             | `hostedZoneId`           |
| `HOSTED_ZONE_NAME`           | `hostedZoneName`         |
| `CERTIFICATE_ARN`            | `certificateArn`         |
| `SES_FROM_EMAIL`             | `sesFromEmail`           |
| `SES_VERIFIED_DOMAIN`        | `sesVerifiedDomain`      |
| `GITHUB_APP_SECRET_ARN`      | `githubAppSecretArn`     |
| `GITHUB_TRUSTED_LOGINS`      | `githubTrustedLogins`    |
| `GITHUB_AGENT_LOGINS`        | `githubAgentLogins`      |
| `GITHUB_PR_TRAILER`          | `githubPrTrailer`        |
| `GITHUB_AUTO_CLOSE_ON_MERGE` | `githubAutoCloseOnMerge` |
| `GITHUB_WAKE_ON_BEHIND`      | `githubWakeOnBehind`     |

The six `GITHUB_*` keys belong to the optional [GitHub wake](./github.md)
feature. Leave `GITHUB_APP_SECRET_ARN` blank and nothing is deployed for it.

> **Allow-list glob gotcha:** repos are matched as `owner/name`, where a single
> `*` matches any run of characters **except** `/`, and `**` matches across `/`.
> So `*` on its own matches nothing of the form `owner/name` and would reject
> every launch with a 403 — use `*/*` (any owner, any name) or `**` to allow all.
> To scope to your own repos, use e.g. `nikovirtala/*`, or a comma-separated list
> like `nikovirtala/kiro-remote,nikovirtala/other` (no spaces).

### Other construct options

Additional options exist on `KiroRemoteProps`
([`packages/cdk/src/construct.ts`](../packages/cdk/src/construct.ts)). The app
entrypoint wires only the context keys above; to set the props below you edit
`bin/app.ts` (or your own thin app) and pass them to the stack. The most useful:

| Prop                   | Default                                   | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ---------------------- | ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cimdAllowedHosts`     | facade host + `claude.ai` always included | Extra hosts permitted as CIMD `client_id` URL hosts.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `maxCloudSessions`     | `30`                                      | How many sessions of all logins together the bridge works on at once (the consumer's reserved concurrency). Each login has its own limit of 10 sessions.                                                                                                                                                                                                                                                                                                                                                                                           |
| `eventTtlDays`         | `30`                                      | Event TTL in days.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `kiroCliVersion`       | —                                         | The `kiro-cli` version baked into the Lambda bridge image via the `KIRO_CLI_VERSION` build arg (which has no default). Also the single opt-in trigger for the real assets (see the [real-asset opt-in callout](#3-choose-your-deploy-context)). Operator-supplied, never hardcoded; required for a real deploy.                                                                                                                                                                                                                                    |
| `preRegisteredClients` | —                                         | A list of `{ name, callbackUrls }` public OAuth clients (e.g. Claude Code, VS Code) that authorize through the facade without a CIMD document. The list is an allow-list the facade checks: each client presents its `name` as the `client_id` at `/oauth/authorize` and may only use the listed `callbackUrls` as `redirect_uri`. It is propagated into the API Lambda (`PREREGISTERED_CLIENTS`); the stack creates **no** Cognito app client for these clients, because the facade authorizes every client against its single facade app client. |
| `customDomain`         | — (default execute-api domain only)       | `{ domainName, certificateArn?, hostedZoneId?, zoneName? }`. When set, the stack creates (or imports) a regional ACM cert and an API Gateway v2 custom domain mapped to the HTTP API. Supply `hostedZoneId` + `zoneName` to validate the cert against a Route 53 zone and create alias `A`/`AAAA` records in it (no manual DNS); omit them for the zone-less manual-CNAME path. See [Pointing `publicBaseUrl` at the API](#pointing-publicbaseurl-at-the-api).                                                                                     |
| `lambdaImage`          | placeholder ECR image                     | Override the bridge Lambda container image. A factory `(cmd) => DockerImageCode` called once per function (consumer, catch-up, caps publisher) so each runs its own handler from the one image. Production deploys pass a factory wrapping `DockerImageCode.fromImageAsset(repoRoot, { file: "packages/bridge/Dockerfile.lambda", buildArgs: { KIRO_CLI_VERSION }, platform: linux/arm64, cmd })`. Gated behind `-c kiroCliVersion`.                                                                                                               |
| `apiLambdaCode`        | inline placeholder                        | Override the API Lambda code with your bundled asset.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

> The defaults for `lambdaImage` and `apiLambdaCode` are
> placeholders so the construct synthesizes with no Docker build and no
> bundling step (the CDK unit tests rely on this). A production deploy must
> override them (image + Lambda code) so the stack actually serves traffic; this
> repo's app always does, from the required `kiroCliVersion`.

## The Lambda bridge

The bridge is serverless. Every deploy provisions:

- the **consumer**, a container-image Lambda function (arm64) that consumes the
  SQS FIFO command queue and launches and drives cloud sessions;
- the **catch-up function**, a durable function from the same image
  (`catch-up-durable.handler`) that follows detached turns to their end;
- the **caps publisher**, a third function from the same image that writes
  `CONFIG#CAPS`, invoked once right after deploy (a CDK Trigger custom
  resource) and then on a 6-hour schedule.

A fourth schedule, the **reconcile** (`KiroRemoteReconcileSchedule`, every 6 hours), is an
EventBridge rule that sends one `reconcileAll` command to the command queue (message group
`reconcile`); the consumer handles it, so it needs no function or grant of its own. It finds
idle sessions that were deleted in Kiro ([the MCP guide](./mcp.md#a-session-deleted-outside-kiro-remote)),
and it sends the delete again for a session whose delete command was lost (a mark older than 25 hours,
[below](#a-delete-that-kiro-does-not-confirm)).
Its metrics are `SessionsReconciled`, `SessionsDeletedExternally` (dimension `detectedBy`) and
`DeletesResent`.

All three talk ACP directly to kiro-cli's bundled engine (see
[direct engine](#how-the-lambda-path-drives-cloud-sessions-direct-engine)).
There is no VPC and no long-running task. Operational details:

- **Image.** All three functions run the container image built from
  [`packages/bridge/Dockerfile.lambda`](../packages/bridge/Dockerfile.lambda)
  (arm64, with the consumer, catch-up and caps-publisher handler bundles). It is built
  from the required `-c kiroCliVersion=<ver>`, so deploy needs Docker. A build
  stage installs that kiro-cli version and runs `kiro-cli acp --agent-engine=v3`
  once to unpack its bundled engine: the `node` binary goes to `/opt/kiro/node`
  and the engine release directory to `/opt/kiro/kas/<ver>-<hash>`, with
  `/opt/kiro/kas/current` symlinked to it. The build fails loudly when `node`
  or `acp-server.js` is missing. The runtime stage copies only `/opt/kiro`;
  kiro-cli itself is not in the runtime image. See
  [Building the bridge image](#building-the-bridge-image).
- **Catch-up function.** A Lambda durable function (arm64, same memory as the
  consumer, 5-minute function timeout, which only has to cover one `session/load`
  round). Its durable config has an execution timeout of 6 h 30 min (the 6 h
  catch-up expiry plus a margin, so the code's own check fires first) and a
  14-day retention period. A durable function must be invoked through a
  qualified ARN, so CDK publishes a version and an alias `live`; the consumer
  gets the alias ARN as `CATCH_UP_FUNCTION_ARN` and `lambda:InvokeFunction` on
  that alias only. Versions are retained (`RemovalPolicy.RETAIN`) because an
  execution stays pinned to the version that started it for up to 6 h 30 min.
  The role gets the table, bucket, read access to the logins' Kiro API keys, the right to send to the
  command queue and, with the GitHub feature, the GitHub queue, plus
  `lambda:CheckpointDurableExecution` and `lambda:GetDurableExecutionState`
  scoped to the function's own ARN with a version wildcard (`<arn>:*`). It uses
  an explicit role, so CDK does not attach the broader AWS managed
  `AWSLambdaBasicDurableExecutionRolePolicy`. It has no event-source mapping.
- **Concurrency.** `maxCloudSessions` maps to the consumer function's RESERVED
  CONCURRENCY. Because the queue is FIFO and the producer sets
  `MessageGroupId = sessionId`, SQS already serializes work per session; the
  reserved concurrency caps how many DISTINCT sessions run in parallel, for all
  logins together. The default of 30 is enough for three logins with ten running
  turns each. It comes out of the region's Lambda concurrency quota, which has
  to have room for it.
- **Visibility timeout.** The command queue's visibility timeout is 15 minutes
  (the consumer's timeout), so a long cloud turn is not redelivered mid-flight.
- **Capabilities publish.** Until the first publish succeeds,
  `GET /capabilities` and `GET /models` return the empty-capabilities fallback
  (see the CONFIG#CAPS caveat above). A transient failure self-heals on the
  next scheduled run.
- **Kiro API keys.** The consumer and the catch-up function read the key of a
  session's login from Secrets Manager for every command (see
  [Kiro API keys](#4-kiro-api-keys)). The caps publisher reads none: `initialize`
  answers with a dummy key. `AWS_REGION` is a reserved Lambda variable and is
  never set by the construct.

### Operations cloud sessions do not support

All 19 MCP tools and every REST route stay available, but some operations have
no meaning on a cloud session:

- **cancel** is rejected while a turn is running and is a no-op when the
  session is idle. The turn runs to completion; send a new prompt afterwards.
- **setConfig** and **answerPermission** commands are logged no-ops.
- **Permission lists are always empty.** Cloud turns never ask for permission.
- **adopt** (ACP session-load of an existing session) is rejected.
- **A mid-turn steer** is refused in the call (409, `steer_unsupported`; a steer
  that raced is kept on the queue). An idle-session steer is just a new prompt
  turn. A busy prompt with **`whenBusy=queue`** is not rejected: it waits on the
  session's queue and runs as its own turn when the turn in front of it has
  ended ([the prompt queue](./mcp.md#the-prompt-queue-kiro_send_prompt-with-whenbusy)).
- **`kiro_list_models` / `GET /v1/models` returning no models is expected** for
  cloud and autonomous sessions.

Because a busy cloud session takes no prompt, a GitHub wake never goes into a
busy session: it is written to the session's inbox and `drainInbox` starts a
turn from it only when the session is idle and no prompt is queued
([GitHub wake](./github.md)).

Each rejection is persisted as a client-visible `turn.failed` event
(`rawType: "operation_rejected"`, with the rejected `operation` and a `reason`
in the payload), so a client polling `GET /v1/sessions/{id}/events` sees why the
command did nothing. The command message is then acked (deleted). The command
queue is a DLQ-less FIFO keyed by `MessageGroupId = sessionId`, so leaving a
permanently unsupported command for redelivery would redeliver it every
visibility timeout and block every later command for that session. The API
refuses a steer for a busy session itself, so a prompt command is not rejected
this way; the rejections left are a steer or cancel command and `adopt`.

#### Why a queued prompt is stored, not sent on

A turn runs inside the invocation that started it, so the FIFO group is blocked
until that turn ends or detaches. A prompt sent meanwhile is delivered to the
consumer afterwards, usually to a session that is still `running` (a detached
turn). A cloud turn cannot be interleaved with, so the consumer keeps the prompt
instead: a `QPROMPT#<turn id>` item of the session, written by the API before the
command is sent (so GET shows it at once). The settle of every turn (live, failed,
or a catch-up finishing) starts the oldest queued prompt: it is claimed
(`queued` to `delivered`, one winner) and sent back to the command queue as a
`prompt` command with `queued: true`, which starts the turn only from the claimed
state (`delivered` to `started`) and gives the prompt back when the session is not
idle. So prompts run one at a time, in order, once. The consumer and catch-up
functions need `COMMAND_QUEUE_URL` and permission to send to the command queue for
this, with or without the GitHub feature. Stuck claims (a command lost for good)
are taken back after 30 minutes.

### How the Lambda path drives cloud sessions (direct engine)

None of the bridge functions runs kiro-cli. kiro-cli 3.8.0
starts its engine (KAS, a Node program) with `prctl(PR_SET_PDEATHSIG)`, and
Lambda rejects that call with `EPERM`, so `kiro-cli acp` cannot start there.
Instead the handlers start the engine kiro-cli would have started, from the
copy unpacked into the image:

```text
/opt/kiro/node --experimental-wasm-modules \
  /opt/kiro/kas/current/node_modules/@kiro/agent/dist/server/acp-server.js \
  --transport=stdio
```

with `KIRO_API_KEY` (the key of the session's login), `CLOUD_CONFIG_ENDPOINT` and
`KIRO_REMOTE_SESSIONS_ENDPOINT` set to `https://app.kiro.dev`,
`NODE_USE_SYSTEM_CA=1`, `KIRO_LOG_LEVEL` (default `debug`), and the function's
`PATH`, `LANG` and `TZ`. It gets no other variable of the function, its AWS
credentials included. `HOME`, `KIRO_HOME`, `TMPDIR` and the working directory are
in a new directory under `/tmp/workspace/engines`, which is deleted when the
engine stops. `KAS_NODE` and
`KAS_SERVER` override the two paths for local runs
([`packages/bridge/src/kas-engine.ts`](../packages/bridge/src/kas-engine.ts)).

The consumer talks ACP over the engine's stdio:

- `initialize` on every engine start.
- **Launch:** `session/new` with
  `_meta.kiro = { executionTarget: { kind: "cloud-sandbox" }, sessionSource: "remote", repositories: [...] }`,
  which creates the cloud session and returns its id, then `session/prompt`.
- **Follow-up:** `session/load` with `_meta.kiro.sessionSource = "remote"` (the
  replayed history is not recorded again), then `session/prompt`.
- **Delete:** `session/delete` with `_meta.kiro.sessionSource = "remote"`
  (the row is marked deleted only when Kiro has confirmed it, otherwise the delete is tried again:
  [below](#a-delete-that-kiro-does-not-confirm)). A caller's delete first
  writes `deleteRequestedAt` on the session when it is missing (see
  [deleting while a turn runs](#deleting-a-session-while-a-turn-runs)).

Each command, and each catch-up run, starts its own engine process and stops
it before the invocation returns, because Lambda freezes child processes
between invocations. Streamed `session/update` notifications are normalized and
written to the DynamoDB event log as they arrive. There are no permission
requests on the cloud path.

The diagram shows one turn from its command to its settle, including the
detach path described next.

```mermaid
sequenceDiagram
    autonumber
    participant Q as FIFO command queue
    participant C as Consumer Lambda
    participant E as Engine (child process)
    participant K as Kiro cloud
    participant D as DynamoDB
    participant F as Catch-up function (live alias)
    Q->>C: launch or prompt command
    C->>E: start engine, initialize
    C->>E: session/new or session/load, then session/prompt
    E->>K: run the turn in the cloud sandbox
    loop while the turn runs
        K-->>E: session/update
        E-->>C: notifications
        C->>D: append normalized events
    end
    alt the turn ends in time
        E-->>C: prompt response
        C->>D: settle the turn, session idle
    else 90 s left before the 15-minute timeout
        C->>D: flush events, META stays running
        C->>E: stop the engine (the cloud turn keeps running)
        C-)F: async invoke, execution name cu- plus a hash of the turn
        loop catch-up-N, then wait-N (60 s), until turn_end
            F->>E: start a fresh engine
            E->>K: session/load replays the session
            F->>D: append the events the log is missing
        end
        F->>D: settle the turn, session idle
    end
    Note over C,F: Every settle runs one helper: close the turn row, harvest<br/>PR links (GitHub wake only) and drain the wake inbox.
```

**Detach and catch-up.** The turn runs in Kiro's cloud sandbox, so the
invocation does not have to wait for it. When the turn is still running with
90 s left before the 15-minute deadline (the consumer's `DETACH_MARGIN_MS` env
var overrides the 90 s, in milliseconds), the consumer flushes what it has,
stops the engine (the cloud turn keeps running), logs `turn_detached`, emits
the `TurnDetached` metric, and starts a durable execution of the catch-up
function (asynchronous invoke of the `live` alias, execution name `cu-` plus the
first 40 hex characters of `sha256(sessionId:turnId)`, so a repeated start for
the same turn is deduplicated; `catch_up_started`). While detached, the session META stays `status: running` with
`activeTurnId` set to the turn. The execution loops: a `catch-up-N` step starts a fresh engine, makes
one remote `session/load`, and compares the replay of the detached turn with
the events already in the log for that `turnId`. The catch-up message carries
the turn's position among the replay's turns (1 for a launch; for a follow-up,
the number of turns in the load replay taken before the prompt, plus 1), so a
replay that does not hold the turn yet writes nothing and is retried (`catch_up_pending` then
logs `turnFound: false`, `turnOrdinal`, `replayTurns`, the turns the replay held, and
`steeringQueued`, whether the turn's log holds a `steering_queued` event). A
redelivered command that finds its own turn still running (its first delivery
died before it could detach) reads the turn's row first, and starts a catch-up
only when Kiro may have the prompt; the same execution name makes this
idempotent, and [the next section](#a-turn-whose-prompt-kiro-never-got) says what
the row decides. A row from a worker of the version before the mark has no
position: its catch-up uses the replay's last turn, and writes nothing if that
turn's text diverges from the log (`catch_up_segment_mismatch`). Text chunks are matched by prefix,
tool calls by `(toolCallId, status)`, other events by count, so only missing
events are appended and a repeated catch-up writes nothing twice. When the
replay contains `turn_end`, the turn settles (`prompt.response`, session back
to `idle`, `CatchUpCompleted`); otherwise the execution waits (`wait-N`, 60 s by default; the catch-up
function's `CATCH_UP_DELAY_SECONDS` overrides it) and runs the next round. The
waits are suspended by the platform, and one execution stays far below the
30,000 operation limit (about 720 operations in 6 h). A failed step is attempted
up to 3 times in total; if it still fails the handler treats the round as pending and waits again (the 6 h expiry then fails the turn once the dependency is back); a failed `session/load` is a round, not a failed execution.
A turn with no `turn_end` 6 h after it detached is failed like any failed turn
(`turn.failed` with `rawType: "catch_up_expired"`, `CatchUpExpired` and
`CloudTurnFailed` metrics, session back to `idle`). A catch-up for a
session that is gone, failed, or has moved to another turn ends the execution
without writing (`catch_up_stale`). Inspect executions with
`aws lambda list-durable-executions-by-function` and
`get-durable-execution-history` (see [testing.md](testing.md)).

The catch-up function has no reserved concurrency on purpose: `maxCloudSessions` bounds the consumer only, and a reserved value would also set aside account capacity for a function that mostly waits (waits hold no concurrency). Set one on `CatchUpFn` if you need a hard cap on engines during catch-up.

Because META stays `running`, a cancel sent during a detached turn is rejected as
mid-turn, exactly as it is during a live turn, and the API refuses a steer. A `whenBusy=queue`
prompt waits on the queue, and the settle of the catch-up starts it. `adopt` is
not supported.

A turn whose `session/prompt` is answered with "The connection to the cloud session was
lost before the turn finished" is not failed at once. That breaks the engine's connection, about
ten minutes after the prompt in both turns of this kind in the logs, and the one of the two that
could be checked (27 December 2026) went on in Kiro's sandbox for another hour; the other cannot be
checked. So the turn is detached (`turn_detached` with `reason: "connection_lost"`) and followed as
any detached turn: the session stays `running`, the next prompt waits on the queue and runs after
the turn has ended, as a turn of its own at its own place, and the turn ends with Kiro's own end or
at the 6 h limit. A session marked for deletion looks for the mark first, as for a detach, and
starts no catch-up. Any other error still fails the turn at once. When Kiro does drop a turn with
the connection, the turn ends at the limit instead of at once.

**Version pinning.** The engine's launch command, environment and `_meta`
fields are an internal, unversioned kiro-cli interface. They were verified
against kiro-cli 3.8.0; bumping `KIRO_CLI_VERSION` needs the engine smoke in
[testing.md](testing.md#building-the-bridge-image-and-the-engine-smoke) to
pass again.

#### A turn whose prompt Kiro never got

A worker gives the session its turn (`status: running` and `activeTurnId`), writes
the turn's row, starts the engine, loads the Kiro session and sends the prompt.
The command that started it is delivered again when the worker dies or one of
its writes fails, and the stored record has to say whether Kiro got the prompt.
The turn's row says it ([ADR 8kq404jn](adr/decisions/8kq404jn-record-on-a-turns-row-whether-its-prompt-was-sent-and-end-an.md)).
It is written once, only when there is none, with `sendState: "not_sent"`. Right
before the prompt (and before the read of the delete mark, which stays the last
thing before the prompt) the worker writes `sendState: "sending"` with
`turnOrdinal`, the turn's place among the turns of Kiro's history, and `sendingAt`.
That is one conditional write of the turn's row for each turn, refused for a row
that has ended, and since a row is never written again, a turn that has ended stays ended.
A worker of the version before still writes the row without that condition while a deploy runs.

A command that carries a turn id and finds that the session does not hold that turn
reads the turn's row: a prompt command in `steer`, before the queue's entry and the
runtime's own list of turns are looked at, and a launch that was issued already. A row
that is there means an earlier delivery started the turn, and its end may have stopped
after it gave the session back, before the settle that ends the row and starts or fails
the next queued prompt. The worker logs `turn_already_recorded` (with the row's `status`
and `stopReason`), starts nothing, and finishes what that end left undone
(`turn_finished_by_redelivery`; for a turn that Kiro never got, `turn_not_sent` as
below). That finish can run more than once, which is harmless: the turn row's first
ending stands, the event of the turn's end is written only when the log has none, the
session is given back only while it holds the turn, a queued prompt is claimed by one
drain only, and the harvest of pull requests is idempotent. A launch that failed before
its turn had a row is settled again, which fails the prompts that wait on its queue. A
wake starts only while its inbox items are still claimed for it; otherwise it logs
`wake_items_not_held` and starts nothing. Every prompt that the API accepts has an entry
on the queue (a `steer` or `reject` prompt to an idle session one that is claimed for its
command), so an entry that has failed or started keeps a later delivery from starting
the prompt even when no row could be written.

A command that is delivered again and finds its turn active logs `turn_redelivered`
with what the row says:

| `send`        | The row                                  | What the second delivery does                                                                                                                                                                     |
| ------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `never_sent`  | none, or `sendState: "not_sent"`         | Kiro never got the prompt. The turn ends once, as failed with `stopReason: "not_sent"`, and the session takes the next prompt. Nothing starts the turn again.                                     |
| `may_be_sent` | `sendState: "sending"` and `turnOrdinal` | A catch-up looks for the turn at that place in Kiro's history, and only there. A replay that does not hold it leaves the round pending, and the turn ends at the 6 h limit as `catch_up_expired`. |
| `unknown`     | an open row without `sendState`          | A worker of the version before wrote it. Caught up as it was: no place, the replay's last turn. Such a row can be open for up to 4 days after the deploy (the command queue's retention).         |

A row that has ended while the session still runs the turn (its worker stopped before it
gave the session back) is finished at once, as for `turn_already_recorded`.

The end of a turn whose prompt Kiro never got (`turn_not_sent`, an error line with
`launch`, `by` (`worker` when the worker that did not send it knows, `redelivery`
when the row says so), the row's state and the `error`; it counts `CloudTurnFailed`, or
`CloudLaunchFailed` for a launch) is the same everywhere:

- The row is `failed` with `not_sent`. A redelivery ends the row with a condition on
  `not_sent`, so that of a worker that marks the row `sending` and a redelivery that
  ends it, one write stands: a slow first worker whose write of `sending` is refused
  logs `prompt_not_sent_turn_already_ended` and sends nothing. The command queue's
  visibility timeout is 15 minutes, the consumer's own timeout, so a second delivery
  does not come while the first worker still runs; the conditions make that true without it.
  A turn that had no row gets a failed one, with the command's prompt; when that write
  fails the worker logs `unsent_turn_row_not_written` and goes on.
- The queued prompt is failed with `not_sent` (its `turn.failed` is the turn's one end,
  `rawType: "queued_prompt_failed"`); one that had `started` is ended by the turn's own
  `turn.failed` (`rawType: "prompt_not_sent"`, payload `reason: "not_sent"`).
- A queued prompt that was failed while its turn was being stored, in a session that is not
  marked (the API failed it as `not_sent` after a send that it took for lost), does not run: the
  write that marks it started finds it `failed`, and the turn ends here, as a turn that Kiro never
  got. The prompt's own `turn.failed` (`queued_prompt_failed`) is the turn's one end (issue
  `w2d84w8s`). In a marked session the delete ends it, as above.
- A wake's items go back to `pending`, counted and not due for 1, 2, 4, 8 and then 14
  minutes; the sixth such turn drops them with `not_sent`
  ([ADR zkat313y](adr/decisions/zkat313y-retry-a-wake-whose-prompt-kiro-never-got-a-bounded-number-of.md)).
  The worker sends a delayed `drain` message on the GitHub queue for that time plus 2
  seconds (`wake_drain_scheduled`, with `delaySeconds`) before it gives the session back;
  a later delivery that finishes the same end sends it again. The settle's drain takes
  the session's other pending items at once. The waits add up to 29 minutes, and each
  try takes its own time on top: up to the command queue's 15 minutes when its worker
  stops and the command comes back.
- The session goes back to `idle` with no active turn, when it still holds the turn. A launch's session goes to `failed`.
- A marked or deleted session keeps its own way: the worker logs `turn_not_started_session_deleting`
  with `at: "turn_not_sent"` (or `turn_recorded`) and the delete ends the turn once (`session_deleted`).
- A Kiro error at the load (`session/load` answers an error), or a login without a Kiro key, is
  not this case: the turn fails with that error (`turn_failed`, `kiro_key_unavailable`), and a
  wake's items are consumed and not tried again (issue `sep15a8f`).

A launch command that is delivered again long after its own turn, while another turn runs, ends
and catches up nothing (`launch_redelivered_for_another_turn`).

The write that gives a launch its first turn can fail while the worker lives: the launch fails
(`launch_first_write_failed`, with the `kiroSessionId` that `session/new` made and nothing names) and the
session is `failed`, not `provisioning` for ever. Looking for that Kiro session is issue `k55r702j`.
A launch that cannot even write `failed` is launched again by its redelivery, in the same container too.

#### Deleting a session while a turn runs

A caller's delete is accepted at once, whatever the turn is doing. The API sends the delete
command, writes a mark on the session, `deleteRequestedAt`, that says a delete was accepted, and fails
the queued prompts, in this order ([the call](./rest-api.md#deleting-a-session)). The command is on the
session's queue behind the message of the turn the consumer follows (up to about 13.5 minutes), and
the mark is what lets the worker give way: it reads the session every 2 seconds (about 405 reads of
one item for a turn of 13.5 minutes). When the mark is there it writes the
events it holds, stops its engine and returns, with no settle, harvest, drain or
catch-up. It logs `worker_stopped_for_delete_mark` with the session, the turn and
the age of the mark in milliseconds (`markAgeMs`). The session stays `running`
with its `activeTurnId`, and the delete command behind it on the queue ends the
turn (`turn.failed` with `session_deleted`) and the session, within about a minute of the call.
Work in progress is lost, and a push that was under way may still have reached GitHub. A turn that ends by
itself before the worker looks stays `completed`. A catch-up round that finds
the mark stops the same way (the same log line, with `stoppedIn: "catch_up"`),
and a marked session is never handed to a catch-up. A read that fails counts as "no mark" and is logged once for the turn
(`mark_read_failed`).

A prompt that was failed while its turn was being stored (the API fails the open prompts right after
it writes the mark, and a drain that finds the mark fails them too) gives its turn one end. When the
write that marks the prompt started answers that it is no longer `delivered`, or fails, the worker
reads the session: a marked one stops the turn (`turn_not_started_session_deleting` with `at:
"prompt_start"`, the row stays `running` for the delete command), a deleted one finishes late
(`turn_finished_after_delete`), and a read that fails counts as no mark (`mark_read_failed` with
`step: "prompt_start"`). The delete command then decides who owns the end before it ends the row:
when the prompt has failed and its `turn.failed` (`queued_prompt_failed`) is in the log, the row is
ended with no event of its own; otherwise it writes `turn.failed` with `session_deleted`. A prompt
still `delivered` (a worker that died before it marked it started) is failed by the delete first.
The one case left with two ends is a caller that has written the prompt's status and not yet its
event at the moment the delete command looks (issue [`cbqytesc`](./issues/items/cbqytesc-a-prompt-failed-by-the-api-while-the-delete-looks-gives-its.md)).

Nothing starts in a marked session. The worker reads the mark three more times before a turn is
running: before `session/new`, before `session/load` and right before it sends the prompt to
Kiro (only code that does not wait stands between the last read and the prompt). When one finds it,
the turn does not start, and the worker logs `turn_not_started_session_deleting` with the step
(`at`: `session_new`, `session_load`, `prompt` or `prompt_start`; `turn_write` when the repository refused the write
that gives the session its turn, `session_new_write` for a launch whose first write was refused).
A read that fails is logged as `mark_read_failed` with the step, and the work goes on. A stopped wake turn puts its claimed items back to `pending`; when that fails at `session_load` or `prompt` it is logged as `wake_release_failed` (session, turn, step, error) and the item stays `delivered`, since the turn is recorded and the delete command ends it. A Kiro session that the worker deletes itself is logged as `orphan_kiro_session_deleted`, with its id; when the write of the id alone was the cause, `launch_kiro_id_not_stored` comes before it, with the answer of the write (`failed`, `deleted` or `missing`). A launch that finds its session deleted logs `orphan_kiro_session_deleted` without it. A delete that
lands after the last read is seen by the 2-second read of a followed turn.
What a stop leaves for the delete command: before `session/new` the session has no Kiro id and no
turn row; the launch's prompt stays on the queue as `delivered` and the delete fails it. When the
mark lands while `session/new` runs, the write that gives the session its first turn is refused, the
Kiro id is written alone (`launch_kiro_id_kept_for_delete`) and the delete command deletes that Kiro
session; when that write fails as well (`launch_kiro_id_write_failed`) or the session is deleted
already, the worker deletes the Kiro session itself. After the turn was stored, the turn row stays
`running` and the delete command ends it as `failed` with `session_deleted`. The drains of the
prompt queue and of the wake inbox treat a marked session as a deleted one: queued prompts fail
with `session_deleted`, and wakes are dropped with the reason `session_deleted`.

The bridge writes the mark itself when it takes a caller's delete and the mark
is missing, before it calls Kiro. A delete that finds the mark is never put off,
whatever its source, and a delete delivered twice writes no second mark. When
Kiro says that a marked session is gone, the session is closed as deleted by
kiro-remote (`deletedReason` is not `external`).

Its metric is `TimeToDeleted`, in milliseconds: the time from the mark to the
write that made the session `deleted`. For a caller's delete the mark is the API's, written when
the call answered, so the metric is the time the caller waited for `deleted`: it should stay at
the 2 to 15 seconds of a followed turn and a free worker, and a minute or more means a worker that
was killed or a Kiro that does not answer. When the API died between the command and the mark, the
mark is the bridge's, written when it took the command, and the metric understates the wait. A
session that was deleted without a mark counts nowhere.

An automatic close (a delete command with source `webhook`) is not a caller's
delete and does not end a turn. It names the turn it was decided after
(`afterTurnId`, the turn of the message that asked for the decision), and the bridge writes the mark for it only when the session is
`idle`, that turn is still the last one and no prompt is queued; the first two are
conditions of the write itself. [How the close behaves](./github.md#a-close-is-carried-out-for-the-turn-it-was-decided-after)
is described with the GitHub feature. What the bridge logs and counts:

| Log line                                                                         | Metric (`KiroRemote`, service `kiro-remote-bridge`)                                                                                                             | When                                                                                                                                                                          |
| -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `auto_close_carried_out` (`sessionId`, `afterTurnId`, `mark`)                    | `TimeToDeleted` when the mark was written by this close; `WakesDropped` with `reason=auto_closed` (`session_deleted` for a wake a drain dropped after the mark) | The mark was written (`mark: written`) or found (`already`, `deleted`, `missing`), and the close is a delete from then on                                                     |
| `auto_close_deferred_turn` (`sessionId`, `reason`, `status`)                     | `AutoCloseDeferred` with `reason=turn_running`                                                                                                                  | A turn runs, followed or detached. `closeAfterQueue` is written while the session is still in that status                                                                     |
| `auto_close_deferred_queue` (`sessionId`, `reason`)                              | `AutoCloseDeferred` with `reason=prompt_queued`                                                                                                                 | A prompt is queued                                                                                                                                                            |
| `auto_close_decided_again` (`sessionId`, `reason`, `decidedAfter`, `lastTurnId`) | `AutoCloseDecidedAgain` with `reason=later_turn`                                                                                                                | A later turn has run and ended: the bridge asks the GitHub consumer for the decision again, for `lastTurnId`, harvesting every turn since the one the close was decided after |
| `auto_close_not_asked_again`                                                     | none                                                                                                                                                            | The decision could not be asked for again because the bridge has no GitHub queue; the session stays                                                                           |
| `auto_close_not_deferred_mark_found`                                             | none                                                                                                                                                            | A put-off found the mark on the item it wrote over, so the delete went on                                                                                                     |

A close is put off or decided again a few times for one session at most (once for
each turn that started in between). An `AutoCloseDeferred` that is not followed by
a close or an `AutoCloseSkipped` after the turn ends means a flag that nobody read:
look at `closeAfterQueue` (and `closeAfterTurnId`, the turn the close was decided after) on the session. An error of the mark's write fails the
command, which the queue delivers again (`command_dispatch_error`).

[The design](./design/delete-during-a-turn.md) has the reasons and the other
cases, and [ADR tdqj4fjt](./adr/decisions/tdqj4fjt-mark-an-accepted-delete-beside-the-status-and-send-its.md) the decision.

#### A delete that Kiro does not confirm

A session with a Kiro id is `deleted` only when Kiro has said so: `session/delete` succeeded, or
`session/load` after a failed call answers that the session does not exist (`delete_confirmed_by_load`).
A session with no Kiro id is closed at once, and a session that is `deleted` already is not asked
again. An ordinary delete makes the same calls to Kiro as before (`initialize`, `session/delete`);
the `session/load` comes only after a failure, in the same engine.

When Kiro does not confirm, the command is tried again without a call by the client, for 24 hours
from the mark:

- **When.** The wait before the next attempt is the age of the mark at the failure, at least 30
  seconds and at most 15 minutes: about 30 seconds, 1, 2, 4 and 8 minutes, then every 15 minutes
  (about 100 attempts in 24 hours). No counter is stored. The consumer sets the wait as the
  visibility timeout of its own message, in whole seconds, before it reports the record as failed
  (`delete_retry_scheduled`, with `waitSeconds`). A command whose mark is not known (the write of the
  mark failed and the session can't be read) has no age and comes back after the queue's 15 minutes.
- **What the session shows.** `running` or `idle` as before, with `deleting: true`, and it keeps its
  slot. The first attempt that fails ends the turn the delete interrupted (`turn.failed` with
  `session_deleted`, once); the queued prompts were failed before the first attempt. A later attempt
  finds both ended and writes nothing.
- **How it ends.** Confirmed, as above. Or closed as `unconfirmed` (`deletedReason: "unconfirmed"`,
  `delete_unconfirmed`) when the login has no usable key (the secret does not exist, is empty or is
  scheduled for deletion: Kiro can't be asked), or when an attempt fails later than 24 hours after the
  mark. Every delivery asks Kiro first, so a command that comes late still gets its chance. A key that
  can't be read for another reason (throttling, a timeout, access denied) is a failed attempt like any
  other and closes nothing before the 24 hours are over. The owner reads `session not found: <id> (its
  delete was not confirmed by Kiro: look for the session in Kiro Web, it may still be there)`, and the
  session may live on in Kiro and hold a slot there until someone deletes it by hand.
- **The reconcile finds a command that was lost.** The queue keeps a command for 4 days and has no
  dead-letter queue. The scheduled reconcile (every 6 hours, from the same scan of the table as
  before, so it reads no more) sends a `delete` command (source `bridge`, `commandId` `resend-…`) for
  each session that is not `deleted`, whatever its status, whose mark is older than 25 hours, also
  beyond the limit of 200 idle sessions (`delete_resent`). That command gets one attempt: a delete
  that fails later than 24 hours after its mark closes the record as `unconfirmed`.

**What waits behind a delete that is being tried again.** A failed message is hidden for its wait
and the queue holds back the rest of the session's group until it comes back (the SQS documentation:
"subsequent messages in that group are not made available until the in-flight message is either
deleted or the visibility timeout expires"). Other sessions are not held up, and no worker is held
while the message waits. What can be behind it: prompt and wake commands (the repository refuses
a turn for a marked session, and the queued prompts were failed already, so each finds the session
deleted and its prompt failed once the delete is done), another delete (it finds the mark or the session deleted and finishes what is
left), a `reconcile` (it skips a session that is not idle) and a cancel or steer (handled as for any
deleted session). None of them can start work in a marked session, so nothing there matters while
it waits, and the queue's 4 days are well above the 24 hours.

**The visibility timeout that the function sets.** Checked on 27 December 2026, as the design asked
first. The SQS documentation says that the new timeout counts from the call and applies at once
([`ChangeMessageVisibility`](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/APIReference/API_ChangeMessageVisibility.html)).
The Lambda documentation says only that a failed message comes back "after your queue's visibility
timeout runs out" and does not say whether a timeout that the function set is kept. On the AWS
Emulator 1.0.1407, a Lambda function behind an event source mapping with batch size 1 and
`ReportBatchItemFailures` on a FIFO queue whose timeout was 30 seconds reported a message as failed
after it set its timeout to 5 seconds, and the message came back after 5 seconds, again after 5
seconds, and a message that set nothing came back after 30
([`packages/bridge/test/esm-visibility/run.sh`](../packages/bridge/test/esm-visibility/run.sh), the
times are from the first send):

| Time | What was delivered                             |
| ---- | ---------------------------------------------- |
| 0.3  | `A` (group g1), fails and sets 5 seconds       |
| 1.1  | `C` (group g2): another group is not held up   |
| 1.4  | `N` (group g3), fails and sets nothing         |
| 5.4  | `A` again, and `B` (g1, sent right behind `A`) |
| 10.5 | `A` again, no longer failing                   |
| 31.5 | `N` again: the queue's 30 seconds              |

`B` was held back for as long as `A` was hidden, 5 seconds. The emulator released it together with
`A` and in the same answer, where SQS keeps `A` first and holds `B` until `A` is deleted: on the
emulator the order inside a group after a failure is not the real one, and the timing is. The whole
queue half is also a test (`packages/bridge/test/delete-visibility-emulator.test.ts`, with
`KIRO_REMOTE_EMULATOR_TEST=1`), and the permission is `sqs:ChangeMessageVisibility` on the command
queue, in the consumer's role and nowhere else (`grantConsumeMessages`; the emulator evaluates no
IAM, so a test of the stack pins it). The first real failure shows whether AWS does the same: the gap
between `delete_retry_scheduled` and the next `command_received` of that session must be
`waitSeconds` and not 900. If the call to set the wait fails, the message comes back after the
queue's 15 minutes, as every failed command does, and `DeleteRetryWaitNotSet` counts it.

What the bridge logs and counts for it (metrics in `KiroRemote`, service `kiro-remote-bridge`):

| Log line (level)                                                 | Metric (dimension)                                                              | When, and what to do when it is not zero                                                                                                                                                                                                                                                                     |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `delete_not_confirmed` (warn: `sessionId`, `cause`, `markAgeMs`) | `DeleteNotConfirmed` (`cause`: `kiro` or `key_unreadable`)                      | An attempt that Kiro did not confirm. Not zero while Kiro is down, and it ends with Kiro. If it goes on for hours, look at Kiro's status before the 24 hours are over. `key_unreadable`: Secrets Manager throttles, times out or denies the role; the `kiro_key_unavailable` line names the cause            |
| `delete_retry_scheduled` (info: `sessionId`, `waitSeconds`)      | none                                                                            | The wait was set. The next `command_received` for the session should come `waitSeconds` later                                                                                                                                                                                                                |
| `delete_retry_wait_not_set`, `delete_retry_wait_failed` (warn)   | `DeleteRetryWaitNotSet` (`why`: `no_queue`, `no_receipt_handle`, `call_failed`) | Should stay at zero. The delete is tried again only after the queue's 15 minutes. `call_failed`: the consumer's role lacks `sqs:ChangeMessageVisibility` on the command queue, or the queue refused (the error is in `delete_retry_wait_failed`). `no_queue`: `COMMAND_QUEUE_URL` is not set on the consumer |
| `delete_unconfirmed` (warn: `sessionId`, `kiroSessionId`, `why`) | `DeletesUnconfirmed` (`why`: `no_key` or `window`)                              | Should stay at zero. The record is closed and the Kiro session may live on: open Kiro Web, find the session by `kiroSessionId` and delete it by hand. `no_key`: the login's key is missing, empty or scheduled for deletion, and its owner has to connect again. `window`: Kiro did not confirm for 24 hours |
| `delete_resent` (warn: `sessionId`, `markAgeMs`)                 | `DeletesResent`                                                                 | Should stay at zero. A delete command was lost, which takes a queue that was purged or a consumer that could not run for days. Look at the consumer's errors and throttles over the last days. A `DeletesUnconfirmed` may follow                                                                             |
| `delete_confirmed_by_load` (info: `kiroSessionId`)               | none                                                                            | `session/delete` failed and `session/load` said that the session does not exist: the delete is confirmed. What `session/delete` answers for a session that is gone is not known, so count how often this line comes                                                                                          |
| `reconcile_requested` (info: `sessions`, `deletesResent`)        | none                                                                            | Each run of the reconcile                                                                                                                                                                                                                                                                                    |

`TimeToDeleted` can now be long: a Kiro that does not answer shows up as hours, and a minute or more
still means a killed worker or a Kiro that does not answer. [The design](./design/delete-during-a-turn.md)
(5.1, 5.5, 5.6 and the worked example of the hour in which Kiro is down) and
[ADR 25z69sk5](./adr/decisions/25z69sk5-close-a-sessions-record-only-when-kiro-has-confirmed-the.md)
have the reasons.

## Observability

Every Lambda (API, OAuth callback and token, the three bridge functions, and the
optional GitHub webhook and consumer) uses the same
[Powertools for AWS Lambda](https://docs.powertools.aws.dev/lambda/typescript/latest/)
Logger, Metrics and Tracer. Secrets are read with Powertools Parameters
(`SecretsProvider`, cached). The CDK construct configures them uniformly:

| Setting                        | Value                                                                          |
| ------------------------------ | ------------------------------------------------------------------------------ |
| `POWERTOOLS_SERVICE_NAME`      | `kiro-remote-api`, `kiro-remote-bridge` or `kiro-remote-github`                |
| `POWERTOOLS_METRICS_NAMESPACE` | `KiroRemote`; the GitHub Lambdas set `KiroRemote/GitHub` in code, which wins   |
| `POWERTOOLS_LOG_LEVEL`         | `INFO`; `DEBUG` on the bridge, next to `BRIDGE_LOG_LEVEL` and `KIRO_LOG_LEVEL` |
| Tracing                        | Active X-Ray tracing on every function                                         |

Logs are structured JSON in the Powertools shape (`level` in upper case such as
`INFO`, the text in `message`, plus `service`, `timestamp` and your fields).
Every field passes through the shared `redact()` before it is written, so tokens
and secrets never reach CloudWatch. Metrics are CloudWatch Embedded Metric
Format records. Outside Lambda (tests, local runs) the Tracer disables itself.
The bridge Lambdas also set `TZ=UTC`: the container image's `TZ` is
`:/etc/localtime`, which the Logger cannot resolve, so it would warn on every
invocation.

**Log schema change.** The bridge and GitHub Lambdas previously wrote `ts`,
`msg` and a lower-case `level`. They now write `timestamp`, `message` and an
upper-case `level`, and the GitHub `service` value changed from `github` to
`kiro-remote-github`. The bridge's per-component label moved from `service` to
`component` (`bridge-lambda`, `bridge-caps`), because `service` is reserved by
Powertools. Update any CloudWatch Logs Insights queries, metric filters and
alarms that match the old field names or values. A caller-supplied `message`
field no longer overwrites the log text; use a different key (the transport
uses `errorMessage`).

**Metric changes.** Every metric now carries a `service` dimension. The GitHub
metrics stay in `KiroRemote/GitHub` (checked live), but a graph or alarm on the
old series without the `service` dimension gets no new data. The bridge
metrics (`TurnDetached`, `CatchUpCompleted`, `SessionsLaunched` and the rest)
used to be `metric` log lines only; they are now real CloudWatch metrics in
`KiroRemote`, with `service=kiro-remote-bridge`.

## Pointing `publicBaseUrl` at the API

`publicBaseUrl` is the one canonical `https://<host>` the facade advertises
everywhere (RFC 9728 PRM, RFC 8414 AS-metadata issuer, the Cognito resource
identifier `<host>/mcp`, and the CIMD allow-list). It has to be the real,
reachable host. There are two ways to get there, and the custom-domain way has two DNS
flavours:

```mermaid
flowchart TD
    start{"Use a custom domain?"}
    start -->|"no"| a["Option A: the API Gateway default domain"]
    start -->|"yes"| zone{"Delegate the subdomain<br/>to Route 53?"}
    zone -->|"no, keep DNS at Cloudflare"| b["Option B: manual Cloudflare CNAMEs<br/>DNS_ZONE_NAME set to empty"]
    zone -->|"yes (the deploy.sh defaults)"| r53["The Route 53 alternative"]
    a --> a1["1. deploy with a placeholder PUBLIC_BASE_URL"] --> a2["2. read the ApiUrl output"] --> a3["3. redeploy with publicBaseUrl set to that host"]
    b --> b1["1. deploy, add the ACM validation CNAME"] --> b2["2. add the service CNAME to CustomDomainTarget"]
    r53 --> r1["1. deploy KiroRemoteDnsStack"] --> r2["2. add its NS records at Cloudflare"] --> r3["3. set HOSTED_ZONE_ID, deploy the app stack"]
```

### Option A — the API Gateway default domain

If you do not want a custom domain, point `publicBaseUrl` at the API Gateway
default domain
`https://<api-id>.execute-api.<region>.amazonaws.com`. That domain only exists
once the HTTP API is created, so this is a **two-pass deploy**:

1. Deploy once with any placeholder `PUBLIC_BASE_URL` (for example
   `https://kiro.example.com`) to create the API.
2. Read the generated host from the `ApiUrl` CloudFormation output (see
   [Find the resource identifiers you'll need](#6-find-the-resource-identifiers-youll-need)).
3. Redeploy with
   `-c publicBaseUrl=https://<api-id>.execute-api.<region>.amazonaws.com` so the
   PRM / AS-metadata / Cognito resource identifier / CIMD values all match the
   real host.

No DNS and no certificate are involved: API Gateway serves the default domain
with its own AWS certificate. Do **not** set `customDomain` for this path.

### Option B — a custom domain (recommended)

A custom domain lets `publicBaseUrl` be a stable host you own, e.g.
`https://kiro-remote.nikovirtala.dev`, and avoids the two-pass deploy. The
construct can create the custom domain for you: set the `customDomain` prop
(or the `customDomainName` context key — see below) and the stack provisions:

1. a **regional ACM certificate** for the host, **DNS-validated**, and
2. an **API Gateway v2 custom `DomainName` + `ApiMapping`** to the HTTP API's
   default stage.

There are two DNS flavours of this, both selected by the same `customDomain`
prop:

- **Manual Cloudflare CNAMEs.** The cert is validated with no Route 53 hosted
  zone — ACM emits a validation `CNAME` you add at Cloudflare, and you point a
  service `CNAME` at the regional target yourself. No Route 53 resources are
  created. It suits a **scoped subdomain** (`kiro-remote.nikovirtala.dev`) whose
  parent zone (`nikovirtala.dev`) lives on Cloudflare, and the steps below
  describe it.
- **Automated Route 53 (what this repo's deployment and the `scripts/deploy.sh`
  defaults use).** ACM validation and the alias records are fully CDK-managed
  once the scoped subdomain is delegated to a Route 53 zone; see
  [the Route 53 alternative](#automated-alternative--route-53-delegated-subdomain)
  at the end of this section.

> **The ACM certificate must be in the SAME region as the HTTP API** (API
> Gateway v2 regional custom domains require a regional cert). The construct
> creates the cert in the stack's region automatically, so deploy the stack in
> the region you want — for this deploy that is `eu-north-1` (see
> [the region note](#5-bootstrap-and-deploy)).

[`scripts/deploy.sh`](../scripts/deploy.sh) defaults `PUBLIC_BASE_URL`,
`CUSTOM_DOMAIN_NAME` **and** `DNS_ZONE_NAME` to `kiro-remote.nikovirtala.dev`, and
refuses to run when `DNS_ZONE_NAME` is set without `HOSTED_ZONE_ID`. For the
manual-CNAME path, set `DNS_ZONE_NAME=` (empty) in `deploy.env`; a plain
`./scripts/deploy.sh` then creates the custom domain with no Route 53 zone. The
app also accepts the values as context flags:

```bash
mise exec -- pnpm --filter @nikovirtala/kiro-remote-cdk deploy -- \
  -c publicBaseUrl=https://kiro-remote.nikovirtala.dev \
  -c customDomainName=kiro-remote.nikovirtala.dev
```

Because the certificate is DNS-validated, **CloudFormation blocks on the deploy
until you complete validation** (see the Cloudflare steps below). If you would
rather not have the deploy wait, pre-create the certificate in the same region
and pass its ARN so it is imported instead of created:

```bash
mise exec -- pnpm --filter @nikovirtala/kiro-remote-cdk deploy -- \
  -c publicBaseUrl=https://kiro-remote.nikovirtala.dev \
  -c customDomainName=kiro-remote.nikovirtala.dev \
  -c certificateArn=arn:aws:acm:eu-north-1:<account>:certificate/<id>
```

The certificate ARN is not secret, but it is account-specific: set it as
`CERTIFICATE_ARN` in `deploy.env` (or set `customDomain.certificateArn` in your
own thin app).

#### DNS records to create at Cloudflare

`nikovirtala.dev` is hosted on **Cloudflare** (nameservers `erin.ns.cloudflare.com`
and `duke.ns.cloudflare.com`), **not** Route 53, so the stack does **not** create
any DNS records — you add them in the Cloudflare dashboard. There are two:

1. **ACM validation `CNAME`** (only when the stack creates the cert, i.e. you did
   not pass `certificateArn`). After you start the deploy, the ACM certificate
   enters _Pending validation_. Read the validation record's name and value from
   the ACM console, or with:

   ```bash
   aws acm describe-certificate --certificate-arn <arn> \
     --query 'Certificate.DomainValidationOptions[].ResourceRecord'
   ```

   Add that `CNAME` in Cloudflare. **It must be set to "DNS only" (grey cloud,
   un-proxied)** — if it is proxied (orange cloud) Cloudflare rewrites the answer
   and ACM validation can fail. Once the record propagates, ACM issues the cert
   and the stuck CloudFormation deploy continues.

2. **Service `CNAME` `kiro-remote` → the regional target.** After the deploy
   finishes it prints a `CustomDomainTarget` output (the API Gateway _regional
   domain name_, e.g. `d-xxxx.execute-api.eu-north-1.amazonaws.com`). Read it
   from the deploy output or with
   `aws cloudformation describe-stacks --stack-name KiroRemoteStack --query 'Stacks[0].Outputs'`.
   Create a `CNAME` in Cloudflare: name `kiro-remote`, target the
   `CustomDomainTarget` value.

   **Recommended: set this `CNAME` to "DNS only" (grey cloud) too.** With DNS-only
   the client connects straight to API Gateway, which terminates TLS using the
   ACM certificate for `kiro-remote.nikovirtala.dev` — nothing else to configure,
   and `publicBaseUrl` works immediately.

   > **Advanced (orange cloud / proxied):** if you proxy the service record
   > through Cloudflare, **Cloudflare** terminates TLS at its edge and must have
   > its own certificate for `kiro-remote.nikovirtala.dev` (Cloudflare's
   > Universal SSL usually covers this), with its origin pointing at the API
   > Gateway regional domain. This adds a second TLS hop and more moving parts;
   > start with DNS-only and only proxy later if you specifically want
   > Cloudflare's edge features.
#### After the records resolve

Once both records resolve, `https://kiro-remote.nikovirtala.dev` serves the API
and the facade's PRM / AS-metadata / `McpResourceIdentifier` all line up with
`publicBaseUrl` with no second deploy.

### Automated alternative — Route 53 delegated subdomain

If you prefer ACM validation **and** the service record to be fully CDK-managed
(no manual CNAMEs after a one-time delegation), delegate the scoped subdomain
`kiro-remote.nikovirtala.dev` to its own Route 53 **public hosted zone**. The
repo ships a second stack, `KiroRemoteDnsStack`
([`packages/cdk/src/dns-stack.ts`](../packages/cdk/src/dns-stack.ts)), for exactly
this. Because the delegation at Cloudflare has to happen **between** the two
deploys, this is a **two-stack** flow — a single `cdk deploy --all` cannot
complete first-time setup.

> Everything stays scoped to the `kiro-remote` subdomain: only that label is
> delegated to Route 53; the apex `nikovirtala.dev` and all its other records
> stay on Cloudflare.

1. **Deploy the DNS stack first.** It is synthesized whenever `dnsZoneName` is
   set (`scripts/deploy.sh` defaults `DNS_ZONE_NAME` to `kiro-remote.nikovirtala.dev`):

   ```bash
   mise exec -- pnpm --filter @nikovirtala/kiro-remote-cdk exec cdk deploy KiroRemoteDnsStack
   ```

   Read its `NameServers` output (four Route 53 nameservers) and the
   `HostedZoneId` output when it finishes:

   ```bash
   aws cloudformation describe-stacks --stack-name KiroRemoteDnsStack \
     --query 'Stacks[0].Outputs'
   ```

2. **Delegate the subdomain at Cloudflare.** In the Cloudflare dashboard for
   `nikovirtala.dev`, create four `NS` records for the **`kiro-remote`** name,
   each pointing at one of the Route 53 nameservers from step 1, all **"DNS
   only" (grey cloud)**. Wait for propagation, then confirm the delegation
   resolves to the Route 53 nameservers:

   ```bash
   dig NS kiro-remote.nikovirtala.dev +short
   ```

3. **Deploy the app stack with the zone imported.** Pass the DNS stack's
   `HostedZoneId` as the `hostedZoneId` context key. It is account-specific,
   so set it as `HOSTED_ZONE_ID` in `deploy.env`, then deploy:

   ```bash
   ./scripts/deploy.sh
   ```

   Now the ACM certificate is DNS-validated **against the Route 53 zone**
   (an automatic validation record — no manual CNAME) and alias `A`/`AAAA`
   records are created in the zone pointing at the API Gateway custom domain.
   There is **no further manual DNS**: once ACM issues the cert the deploy
   finishes and `https://kiro-remote.nikovirtala.dev` is live.

The same region rule applies: the cert is created in the stack's region, so
deploy the app stack in the API's region (`eu-north-1` — see
[the region note](#5-bootstrap-and-deploy)). The DNS stack's `NameServers`,
`HostedZoneId`, and `HostedZoneName` outputs are the only values you move
between the two steps.

## Building the bridge image

The bridge image
([`packages/bridge/Dockerfile.lambda`](../packages/bridge/Dockerfile.lambda)) is
`linux/arm64` (the Lambda functions run on Graviton) and is built on the AWS
Lambda Node base image. It has three stages:

```mermaid
flowchart LR
    subgraph deps["deps (node:26-bookworm-slim)"]
        install["pnpm install"] --> bundle["esbuild: three .cjs bundles"]
    end
    subgraph kiro["kiro (lambda/nodejs:26)"]
        cli["install kiro-cli<br/>KIRO_CLI_VERSION"] --> unpack["kiro-cli acp --agent-engine=v3<br/>once, to unpack the engine"] --> opt["/opt/kiro: node + KAS release"]
    end
    subgraph runtime["runtime (lambda/nodejs:26)"]
        final["/opt/kiro + the three bundles<br/>CMD lambda-consumer.handler"]
    end
    bundle --> final
    opt --> final
```

- **deps** installs the workspace with pnpm and esbuild-bundles the three Lambda
  entries, [`lambda-consumer.ts`](../packages/bridge/src/lambda-consumer.ts),
  [`catch-up-durable.ts`](../packages/bridge/src/catch-up-durable.ts) and
  [`caps-publisher.ts`](../packages/bridge/src/caps-publisher.ts), into
  self-contained CommonJS files (`dist/lambda-consumer.cjs`,
  `dist/catch-up-durable.cjs`, `dist/caps-publisher.cjs`). The bundles inline the `@nikovirtala/*`
  workspace code **and** `@aws-sdk/*`, so the runtime image carries no
  `node_modules` and no raw `.ts` source.
- **kiro** installs `kiro-cli` with the official install script, pinned by the
  `KIRO_CLI_VERSION` build ARG (no default), and runs
  `kiro-cli acp --agent-engine=v3` once so it unpacks its bundled engine. The
  engine's `node` binary and KAS release are copied to `/opt/kiro`, with
  `/opt/kiro/kas/current` pointing at the release. The build fails loudly if
  that layout changes.
- **runtime** copies only `/opt/kiro` and the three bundles. kiro-cli itself is
  not in the runtime image. The default `CMD` is the consumer handler; the
  construct overrides it for the catch-up function and the caps publisher, so
  one image serves all three functions.

Why bundle instead of running the TypeScript source directly? Node refuses to
type-strip `.ts` files that resolve under a `node_modules` path (see the Node
["Type stripping in dependencies"](https://nodejs.org/api/typescript.html)
docs). The handlers import `@nikovirtala/kiro-remote-core`, whose package.json
exports a raw `./src/index.ts` reached through pnpm's `node_modules` symlink,
so the unbundled source would fail at module load. Bundling inlines that code,
so there is no bare `@nikovirtala` import and no `.ts` under `node_modules` at
runtime. This mirrors the API Lambda's build-time bundling in
[`packages/cdk/src/api-asset.ts`](../packages/cdk/src/api-asset.ts).

No Kiro API key is ever baked into the image: the bridge reads each login's key at
runtime.

`bin/app.ts` wires this image automatically: the required
`-c kiroCliVersion=<ver>` makes the app pass the construct a `lambdaImage`
factory that builds the repo root (the build context is the repo root because
the Dockerfile COPYs `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`,
`tsconfig.base.json`, `packages/cdk/package.json` (so pnpm installs esbuild
for the bundle step), and the `packages/core` and `packages/bridge` trees).
The call it makes for each function is:

```ts
import { Platform } from "aws-cdk-lib/aws-ecr-assets";
import { DockerImageCode } from "aws-cdk-lib/aws-lambda";

DockerImageCode.fromImageAsset(repoRoot, {
  file: "packages/bridge/Dockerfile.lambda",
  platform: Platform.LINUX_ARM64,
  buildArgs: { KIRO_CLI_VERSION: "<version>" },
  cmd, // ["lambda-consumer.handler"], ["catch-up-durable.handler"] or ["caps-publisher.handler"]
  exclude: [...BRIDGE_IMAGE_EXCLUDES],
});
```

Building this requires a working container runtime (Docker) that can produce a
`linux/arm64` image; CDK builds it during `cdk deploy` on the operator's
machine (`cdk synth` only stages the build context). The app requires
`-c kiroCliVersion`, so every deploy builds the image. The `KIRO_CLI_VERSION`
value is operator-supplied (in `deploy.env`) and never hardcoded in the CDK
code.

## 4. Kiro API keys

Each login has a Kiro API key of its own, and its sessions run with that key and no
other. There is nothing to set up for it before or during the deploy: the key is
entered on the page that connects an assistant
([users.md](./users.md#4-connect-an-assistant-and-enter-the-kiro-key)). To use several
Kiro subscriptions on one deployment, invite one login for each and connect each
assistant with the login of its subscription.

A login's key is the secret `kiro-remote/kiro-api-key/<user id>` in the stack's region.
The stack does not create it and does not list it.

| Function                                      | Access to these secrets                     |
| --------------------------------------------- | ------------------------------------------- |
| Consumer, catch-up                            | Read                                        |
| OAuth callback, which serves the connect page | Create, replace, restore, describe. No read |
| All others, the API included                  | None                                        |

**When a key cannot be read,** because there is none, it was deleted, or Secrets
Manager does not answer, no engine starts and no other key is used. A launch fails
the session and a prompt fails its turn; both say "no Kiro key could be read for this
login" in the event log. The bridge logs `kiro_key_unavailable` with the user id and the
reason (`no_key` or `unreadable`, with the error's name in `cause`). A session whose login has no key can still be deleted, but it may remain in
Kiro: delete it in the Kiro Web console.

**To replace a key,** connect the assistant again and enter the new one. It applies to
the next command. It has to be a key of the same Kiro account: with another one the login's
open sessions are not found, and their records are closed. **To take a key away,** delete the secret:

```bash
aws secretsmanager list-secrets --region eu-north-1 \
  --filters Key=name,Values=kiro-remote/kiro-api-key/ --query 'SecretList[].Name'
aws secretsmanager delete-secret --region eu-north-1 \
  --secret-id kiro-remote/kiro-api-key/<user id>
```

Never commit or echo a real key; use the placeholder `ksk_xxxxxxxx` in notes.

### Coming from the single key

Earlier versions ran every session with one key, named by `KIRO_API_KEY_SECRET_ARN`.
That setting is gone, and nothing takes its place.

1. Before the deploy, see that the region has room for 20 more reserved executions
   (`aws lambda get-account-settings` prints an `UnreservedConcurrentExecutions` of at least
   120), and that `kiro_list_sessions` shows no `running` session. A turn
   that is followed by the catch-up function at that moment can no longer read its key
   and stays `running` until the session is deleted.
2. Deploy.
3. Right after it, connect an assistant again with the login you have, and paste a key of
   the Kiro account its sessions were launched with. They go on from there. With a key of
   another account Kiro does not find them, and kiro-remote closes their records, which
   cannot be undone. Until a key is entered nothing runs for that login: a GitHub wake is
   used up, and a deleted session remains in Kiro.
4. Delete the old secret and the old line in `deploy.env`.

A deploy from the commit before needs the old setting again, so the pipeline cannot
roll this change back.

## 5. Bootstrap and deploy

> **The maintainer's deployment deploys through the [deploy pipeline](./pipeline.md):** every
> merge to `main` deploys, runs the smoke checks and the deployment tasks, and rolls back and
> freezes itself on a failure. `scripts/deploy.sh` below stays the way to deploy your own copy, and
> the pipeline's break-glass path.

If the account/region has never been CDK-bootstrapped, bootstrap it once. The
`aws-cdk` CLI is a dev dependency of `packages/cdk`, so invoke it through pnpm:

```bash
# Bootstrap (once per account/region).
AWS_REGION=eu-north-1 mise exec -- pnpm --filter @nikovirtala/kiro-remote-cdk exec cdk bootstrap
```

Then deploy with [`scripts/deploy.sh`](../scripts/deploy.sh). It reads a
gitignored `deploy.env` at the repo root (template:
[`deploy.env.example`](../deploy.env.example)):

```bash
cp deploy.env.example deploy.env
$EDITOR deploy.env                 # AWS_PROFILE, HOSTED_ZONE_ID, ...
./scripts/deploy.sh --dry-run      # verify profile, account, region and the cdk command
./scripts/deploy.sh --diff         # cdk diff against the deployed stacks (or: pnpm run diff)
./scripts/deploy.sh                # or: mise exec -- pnpm run deploy
```

Before building anything the script:

- checks that the AWS profile resolves to `AWS_ACCOUNT_ID`;
- pins every aws/cdk call to `AWS_REGION` (default `eu-north-1`), so the
  profile's own default region is never used;
- refuses to deploy if `KiroRemoteStack` does not already exist in that region,
  unless you pass `--first-deploy` for a brand-new environment;
- refuses a missing `KIRO_CLI_VERSION`, and `DNS_ZONE_NAME` without
  `HOSTED_ZONE_ID`.

It then runs `pnpm install --frozen-lockfile` (skip with `--skip-install`) and
`cdk deploy --all` with the mapped `-c` flags. `--diff` runs `cdk diff` with the
same flags instead: CDK creates a read-only change set per stack and prints what
a deploy would change, without deploying or building the bridge image.
`--synth` does the same for `cdk synth`. Arguments after `--` go to
`cdk deploy` verbatim, e.g. `./scripts/deploy.sh -- --require-approval never`.
Run `./scripts/deploy.sh --help` for all flags.

The CDK app itself hardcodes no account or region: they come from
`CDK_DEFAULT_ACCOUNT` / `CDK_DEFAULT_REGION`, which the CDK CLI derives from the
active AWS profile / `AWS_REGION`. If you run `cdk deploy` directly instead of the
script, export `AWS_REGION` yourself and pass every `-c` flag the script would.
Without `publicBaseUrl` and `kiroCliVersion` the app refuses to synthesize.

The region you deploy to is stamped into region-scoped resource names — notably
the Cognito managed-login host becomes `<cognitoDomainPrefix>.auth.<region>.amazoncognito.com`
(e.g. `kiro-remote.auth.eu-north-1.amazoncognito.com` for an `eu-north-1` deploy).

**Kiro cloud sandboxes always run in `us-east-1` regardless of where this stack is
deployed** — that is Kiro's side (the bridge's engine talks to Kiro's
`us-east-1` sandboxes no matter your stack region). Deploying the stack in
`us-east-1` as well minimizes latency between the bridge and Kiro, but any region
works.

> The root `deploy` script runs `./scripts/deploy.sh`, so
> `mise exec -- pnpm run deploy --dry-run` works too. Use `pnpm run deploy`
> rather than bare `pnpm deploy`, which is pnpm's own built-in command.

## 6. Find the resource identifiers you'll need

The stack publishes named CloudFormation outputs for everything the next guides
reference, so you do not have to hunt through the resource list. `cdk deploy`
prints them when it finishes; you can also read them back at any time:

```bash
aws cloudformation describe-stacks --stack-name KiroRemoteStack \
  --query 'Stacks[0].Outputs'
```

| Output logical id       | What it is                                                                          |
| ----------------------- | ----------------------------------------------------------------------------------- |
| `UserPoolId`            | The Cognito user pool id (used by `scripts/invite-user.sh` and to inspect clients). |
| `FacadeClientId`        | The public, no-secret facade app client id used by OAuth clients.                   |
| `ApiUrl`                | The HTTP API default endpoint (the facade base host when no custom domain).         |
| `ManagedLoginDomainUrl` | The Cognito managed-login domain base URL (`https://<prefix>.auth.<region>...`).    |
| `McpResourceIdentifier` | The RFC 8707 MCP resource identifier (`<host>/mcp` audience).                       |

When a `customDomain` is configured, two more outputs appear (used to create the
Cloudflare service `CNAME` — see [Option B](#option-b--a-custom-domain-recommended)):

| Output logical id          | What it is                                                                                               |
| -------------------------- | -------------------------------------------------------------------------------------------------------- |
| `CustomDomainTarget`       | The API Gateway regional domain name — the `CNAME` target for your custom host at your DNS provider.     |
| `CustomDomainHostedZoneId` | The region-specific hosted zone id of the custom domain's regional endpoint (for Route 53 alias setups). |

When you use the [Route 53 alternative](#automated-alternative--route-53-delegated-subdomain),
the separate `KiroRemoteDnsStack` publishes its own outputs (read them with
`aws cloudformation describe-stacks --stack-name KiroRemoteDnsStack`):

| Output logical id | What it is                                                                                                                  |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `NameServers`     | The four Route 53 nameservers for the delegated zone — paste these as `NS` records for `kiro-remote` at Cloudflare.         |
| `HostedZoneId`    | The hosted zone id — pass it to the app stack as `-c hostedZoneId=<id>` so it imports the zone for cert validation + alias. |
| `HostedZoneName`  | The delegated zone name (the custom-domain host / zone apex).                                                               |

The managed-login domain is `<cognitoDomainPrefix>.auth.<region>.amazoncognito.com`
with the prefix you passed at deploy time. It is also the passkey relying-party
id, so do not change the prefix or region after users register passkeys.

> Managed Login v2 only renders the hosted login page when a branding style
> exists for the app client; without one the page shows "Login pages
> unavailable". The stack provisions a default (Cognito-provided) branding for
> the facade client, the only app client, so the hosted login page renders out
> of the box. Pre-registered clients have no app client of their own and need
> no branding.

## Next

- [Invite a user](./users.md) (`./scripts/invite-user.sh <email>`; the first sign-in uses an emailed code, a passkey comes after it)
- [Try the REST API](./rest-api.md)
- [Use the MCP server](./mcp.md)
