# Kiro Remote

Kiro Remote is a personal AWS control plane that launches and drives [Kiro Web](https://kiro.dev/web/) agentic coding sessions through an MCP server and a REST API, using the engine bundled with `kiro-cli` over ACP. You deploy it once into your own AWS account, and from then on you and the assistants you authorize can hand real coding work to a hosted Kiro agent.

![A Kiro session in the conversation: its steps as they happen, a box for the next prompt, and its pull requests](./docs/images/session-view-running.png)

## Drive a hosted coding agent from your chat

The MCP server lets any MCP client — such as Claude, Google Antigravity, or Kiro — connect to your own deployment and hand real coding work to a Kiro Web agent, right from the conversation.

- **Hand work over and get the answer back.** Launch a repo-scoped session with a prompt, send follow-ups, and read each turn's final answer. A client with the MCP Tasks extension [gets the answer as the tool result](./docs/mcp.md#tasks-the-turns-answer-as-the-tool-result); any other client follows the turn with a long poll. Some tools, such as cancelling a running turn, are not supported on cloud sessions ([the tools](./docs/mcp.md#the-19-tools)).
- **Watch and steer it in a card.** In any client that supports [MCP Apps](https://modelcontextprotocol.io/extensions/apps/overview) (such as Claude or Google Antigravity), ask to see your sessions and a live card opens in the conversation. Follow a running turn, send a follow-up, link a pull request or delete the session with a click, without spending a model turn. See [Follow and steer sessions from the conversation](./docs/session-view.md).
- **Let GitHub wake it.** Optionally, activity on a pull request the agent opened (merged, closed, changes requested, a comment from you, failing checks) wakes the session with a new turn. See [GitHub wake](./docs/github.md).
- **Teach the model the loop.** The server offers a skill, `kiro-remote-sessions`, through the MCP Skills extension, so the connected model knows the launch, wait and transcript loop, the cloud-session limits and safe retries without learning them by trial and error. Clients without Skills support get the essentials as the server's instructions. See [the skill](./docs/mcp.md#the-kiro-remote-sessions-skill).
- **Retry safely.** Every tool that changes something takes an optional `idempotencyKey`, so a retried call runs at most once in 24 hours ([details](./docs/mcp.md#retrying-safely-idempotencykey)).

Remote MCP clients connect to `<host>/mcp` over Streamable HTTP and sign in through the bundled OAuth 2.1 facade, supporting both Dynamic Client Registration ("Register automatically") and Client ID Metadata Documents (`claude.ai`, `antigravity.google`, `kiro.dev`). Local clients can run the stdio `kiro-remote mcp` command instead. Everything the MCP tools do is also on the [REST API](./docs/rest-api.md).

## Quick start

1. [Deploy the control plane](./docs/deploy.md) into your AWS account.
2. [Invite a user](./docs/users.md) with `scripts/invite-user.sh`. There is no public sign-up.
3. [Connect an MCP client](./docs/mcp.md). The first sign-in uses an emailed code and asks for your Kiro API key; [add a passkey](./docs/users.md#3-register-a-passkey-first-sign-in) after that. Or try the [REST API](./docs/rest-api.md) with `curl`.
4. Ask your assistant to start a Kiro session on one of your repositories, then to show your Kiro sessions.

## How it works

Every client reaches one API Gateway HTTP API in your account. Writes become commands on an SQS FIFO queue, and a container-image Lambda bridge runs them against Kiro cloud over the Agent Client Protocol, through the engine bundled in `kiro-cli`. Each login's sessions run on that login's own Kiro account, with its own Kiro API key. The [operator guide](./docs/README.md#how-the-pieces-fit-together) has the diagram.

| Part                                 | What it is                                                                                                                                                                                                             |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MCP server (`packages/mcp`)          | Streamable HTTP at `<host>/mcp`, and stdio through the `kiro-remote` CLI. Also holds the sessions card (`packages/mcp/src/view`).                                                                                      |
| REST API (`packages/api`)            | API Gateway and Lambda at `/v1`, with an OpenAPI 3.1 contract at `/openapi.json`.                                                                                                                                      |
| Auth facade (`packages/auth`)        | OAuth 2.1 in front of an invite-only Cognito user pool, where users sign in with a passkey.                                                                                                                            |
| Bridge (`packages/bridge`)           | Three Lambda functions from one image: the queue consumer, a durable catch-up for long turns, and a capabilities publisher ([how it works](./docs/deploy.md#how-the-lambda-path-drives-cloud-sessions-direct-engine)). |
| GitHub wake (`packages/github`)      | Optional. A read-only GitHub App's webhook, the event router and the pull request links. Off unless you set `GITHUB_APP_SECRET_ARN`.                                                                                   |
| CDK app (`packages/cdk`)             | `KiroRemoteStack`: DynamoDB, S3, SQS, Cognito, the bridge and the API, with Powertools for AWS Lambda on every function.                                                                                               |
| Shared code (`packages/core`), `e2e` | Schemas and domain types, and a live end-to-end harness.                                                                                                                                                               |

## Documentation

**Using it**

- [Using the MCP server](./docs/mcp.md): connecting a client, the tools, Tasks, the skill and the protocol eras
- [Follow and steer sessions from the conversation](./docs/session-view.md): the sessions card for assistants with MCP Apps
- [Trying the REST API](./docs/rest-api.md)
- [GitHub wake](./docs/github.md) (optional)

**Running it**

- [Operator guide](./docs/README.md): how the pieces fit together, and the order to set things up in
- [Deploying the control plane](./docs/deploy.md)
- [Registering a user](./docs/users.md)
- [The deploy pipeline](./docs/pipeline.md): how `main` deploys itself, with smoke checks, deployment tasks, rollback and freeze
- [SECURITY.md](./SECURITY.md)

**Working on it**

- [Running the tests](./docs/testing.md)
- [AGENTS.md](./AGENTS.md): how changes are made here, for people and coding agents
- Designs in [`docs/design`](./docs/design/), their plans in [`docs/plan`](./docs/plan/), decisions in [`docs/adr`](./docs/adr/) and issues in [`docs/issues`](./docs/issues/)

## Toolchain

Node 26.15.1 and pnpm 12.30.1, pinned in [`.mise.toml`](./.mise.toml). TypeScript runs directly through Node's type stripping, with no compile step. The `kiro-cli` version whose engine the bridge runs is one line, [`packages/bridge/kiro-cli.version`](./packages/bridge/kiro-cli.version), which a scheduled workflow moves when Kiro releases a new stable version ([how](./docs/pipeline.md#the-kiro-cli-version)). See the [operator guide](./docs/README.md#toolchain) for the rest.

## Getting help

For bugs, questions, and feature requests, open a [GitHub issue](https://github.com/nikovirtala/kiro-remote/issues). For anything not suited to a public issue, email the maintainer at [niko.virtala@hey.com](mailto:niko.virtala@hey.com). Security-sensitive reports should go there privately rather than to a public issue; see [SECURITY.md](./SECURITY.md).

## License

MIT.
