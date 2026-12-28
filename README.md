# Kiro Remote

Kiro Remote is a personal AWS control plane that launches and drives [Kiro Web](https://kiro.dev/web/) agentic coding sessions through an MCP server and a REST API, using the engine bundled with `kiro-cli` over ACP.

## Drive a hosted coding agent from your chat

The part I'm most excited about: the MCP server lets a chat client such as Claude connect to your own deployment and hand real coding work to a Kiro Web agent, right from the conversation. No switch to Claude Code needed. From the chat you can:

- launch a repo-scoped Kiro Web session with an initial prompt (`kiro_launch_session`),
- send follow-up prompts and long-poll progress (`kiro_send_prompt`, `kiro_wait_for_events`),
- read back each turn's final answer (`kiro_get_transcript`),
- and list and delete sessions (`kiro_list_sessions`, `kiro_delete_session`). Some tools (for example cancelling a running turn) are not supported on cloud sessions; see [the MCP guide](./docs/mcp.md#the-19-tools). Every tool that changes something takes an optional `idempotencyKey`, so a retried call runs at most once in 24 hours ([details](./docs/mcp.md#retrying-safely-idempotencykey)).

The server also offers a skill, `kiro-remote-sessions`, through the MCP Skills extension: it teaches the connected model the launch, wait and transcript loop, the cloud-session limits, safe retries and pull request linking, so it does not have to learn them by trial and error. Claude and Claude Code load it; clients without Skills support, Kiro among them, get the essentials as the server's `instructions`. See [the skill and the protocol eras](./docs/mcp.md#the-skill-and-the-protocol-eras).

Optionally, GitHub activity on a pull request the agent opened (merged, closed, changes requested, a comment from you, failing checks) can wake the session with a new turn: see [GitHub wake](./docs/github.md).

You deploy it once into your own AWS account. After that, you (and the MCP clients you authorize) can do all of the above either over the REST API or through the 19 MCP tools. A client that declares MCP Apps gets two more, 21 in all, over stdio and on `/mcp` with the 2026-07-28 protocol, and a 2025-era client over `/mcp` gets 19 whatever it declares (see [the session view](./docs/mcp.md#the-session-view-two-more-tools-for-clients-with-mcp-apps)).

Remote MCP clients connect to `<host>/mcp` over Streamable HTTP and sign in through the bundled OAuth 2.1 facade (Dynamic Client Registration is supported, which is what a client's "Register automatically" option uses). Both the 2025 and the 2026-07-28 MCP protocol eras are served. Local clients can run the stdio `kiro-remote mcp` command instead. See [Using the MCP server](./docs/mcp.md).

How sign-in works:

- The user pool is invite-only, and users sign in with a passkey.
- The email-code factor used to bootstrap the first passkey stays usable afterwards. Cognito cannot enforce passkey-only sign-in.
- Every connection ends on a page that shows the application and the login, and asks for the login's Kiro API key when it has none. Each login's sessions run on its own Kiro account.

The API and OAuth callback Lambdas run on the Node 26 runtime, the latest LTS Node.js (the bridge Lambdas are container images). See [Registering a user](./docs/users.md), [SECURITY.md](./SECURITY.md) and [Toolchain](#toolchain).

## Quick start

1. [Deploy the control plane](./docs/deploy.md) into your AWS account.
2. [Invite a user](./docs/users.md) with `scripts/invite-user.sh` (sign-up is operator driven).
3. Connect an MCP client: [Using the MCP server](./docs/mcp.md) (this is where you sign in with an emailed code and enter your Kiro API key; [add a passkey](./docs/users.md#3-register-a-passkey-first-sign-in) after that), or try the [REST API](./docs/rest-api.md) with `curl`.

## What's in the box?

- **MCP server** (`packages/mcp`) exposed in two ways: a Streamable HTTP transport mounted at `<host>/mcp` and a stdio transport via the `kiro-remote` CLI.
- **REST API** (`packages/api`) served by API Gateway + Lambda at base path `/v1`, with an OAuth 2.1 facade in front of Cognito and an OpenAPI 3.1 contract at `/openapi.json`.
- **Bridge** (`packages/bridge`) three container-image Lambda functions (arm64) built from one image: an SQS consumer that launches and drives Kiro Web sessions over the Agent Client Protocol (ACP) against kiro-cli's bundled engine, a durable catch-up function that follows turns that outlive one consumer invocation, and a publisher that records the engine's capabilities. See the [direct-engine path](./docs/deploy.md#how-the-lambda-path-drives-cloud-sessions-direct-engine) for detail.
- **CDK app** (`packages/cdk`) one `KiroRemoteStack` wiring DynamoDB, S3, SQS, Cognito, the Lambda bridge, and the API (with native stage throttling).
- **GitHub wake** (`packages/github`, optional) a read-only GitHub App's webhook ingress, the event router and the PR-link logic. Off unless you set `GITHUB_APP_SECRET_ARN`.
- **Observability** every Lambda uses Powertools for AWS Lambda for logs, metrics, tracing and secrets, configured uniformly by the CDK construct. See [observability](./docs/deploy.md#observability).
- **Auth facade** (`packages/auth`), shared schemas/domain (`packages/core`), and a live end-to-end harness (`e2e`).

## Documentation

Operator and user guides live under [`docs/`](./docs/):

- [Overview and what to do next](./docs/README.md)
- [Deploying the control plane](./docs/deploy.md)
- [The deploy pipeline](./docs/pipeline.md) (how `main` deploys itself: smoke checks, deployment tasks, rollback and freeze)
- [Running the tests](./docs/testing.md)
- [Registering a user](./docs/users.md)
- [Trying the REST API](./docs/rest-api.md)
- [Using the MCP server](./docs/mcp.md)
- [GitHub wake (optional)](./docs/github.md)
- [Plan: Kiro sessions as a view inside the conversation](./docs/plan/session-views.md) and its [design](./docs/design/session-views.md)
- [Plan: A delete that ends a running turn](./docs/plan/delete-during-a-turn.md) and its [design](./docs/design/delete-during-a-turn.md)

## Getting help

For bugs, questions, and feature requests, open a [GitHub issue](https://github.com/nikovirtala/kiro-remote/issues). For anything not suited to a public issue, email the maintainer at [niko.virtala@hey.com](mailto:niko.virtala@hey.com). Security-sensitive reports should go there privately rather than to a public issue; see [SECURITY.md](./SECURITY.md).

## Toolchain

Node 26.15.1 and pnpm 12.30.1, pinned in [`.mise.toml`](./.mise.toml). TypeScript runs directly via Node's native type stripping (no compile step). The API and OAuth callback Lambdas target the matching Node 26 runtime (`nodejs26.x`; the bridge Lambdas are container images), the latest LTS Node.js. See [`docs/deploy.md`](./docs/deploy.md) for the exact setup commands and the runtime note.

The `kiro-cli` version whose engine the bridge image runs is one line, [`packages/bridge/kiro-cli.version`](./packages/bridge/kiro-cli.version). A pull request moves it (a scheduled workflow opens it when Kiro releases a new stable version), [CI starts the engine of that version in the built image](./docs/testing.md#building-the-bridge-image-and-the-engine-smoke) and checks that it answers the way the bridge needs, and the merge deploys it ([how](./docs/pipeline.md#the-kiro-cli-version)).

## License

MIT.
