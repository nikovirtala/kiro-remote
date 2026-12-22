# Design document: A Kiro key for each login

Status: accepted on 2026-12-22, built in #49. The decision is recorded in ADR `a1c1q43y`.

## 1. Context and scope

One kiro-remote deployment runs every session with one Kiro API key. Its owner has several Kiro subscriptions that are kept apart for tax reasons (hobby, work, open source) and uses a different AI assistant for each context, each connected with its own login. This design runs a login's sessions with that login's own Kiro key, so that work done for one subscription is never run on, or billed to, another.

**What exists today:**

| Part                                       | Belongs to                                                                           |
| ------------------------------------------ | ------------------------------------------------------------------------------------ |
| Sessions, links, waits, the change feed    | The login that created them (`createdBy`, the Cognito `sub`)                         |
| The limit of 10 sessions, idempotency keys | The login                                                                            |
| The Kiro API key                           | The deployment: one secret, `KIRO_API_KEY_SECRET_ARN`, read once per container       |
| The engine's home and working files        | The container: `/tmp` directories that the next session's engine finds again         |
| The engine's environment                   | The function: the engine inherits everything, including AWS credentials (`gte8pc82`) |
| The browser's sign-in                      | The browser: Cognito reuses it for the next client that connects                     |

A session already knows its login, and everything a person sees is apart per login. Only what lies below is shared: the key and the surroundings of the engine.

**Scope.** Which key a session runs with, where it is kept, and removing the single key. A launch that Kiro refuses at its own session limit is issue `1ybh4b5e`.

**Sources.**

- Code: `packages/bridge/src/{secrets,kas-engine,lambda-consumer,transport,caps-publisher}.ts`, `packages/core/src/service/{index,links,inbox}.ts`, `packages/github/src/{harvest,consumer}.ts`, `packages/auth/src/{authorize,callback,kms}.ts`, `packages/cdk/src/construct.ts`, `scripts/invite-user.sh`, `deploy.toml`, and the rollback in `@nikovirtala/deployment` 0.1.0.
- Evidence: the image smoke in `docs/testing.md` starts this engine in the Lambda image without AWS credentials and with a dummy key. It answers `initialize` and reaches Kiro.
- ADRs: `2n47hfqw` (the pipeline), `bwram7sv` (the smoke role reads no secrets and no users).
- AWS: a deleted secret [can be restored for up to 30 days](https://docs.aws.amazon.com/secretsmanager/latest/apireference/API_DeleteSecret.html) and [takes no new value until then](https://docs.aws.amazon.com/secretsmanager/latest/apireference/API_PutSecretValue.html); Cognito's [`/logout`](https://docs.aws.amazon.com/cognito/latest/developerguide/logout-endpoint.html) ends the browser's session and drops every other parameter.

**Prior art.** AWS CLI profiles and `gh auth switch` keep several accounts in one tool, and both let the caller pick, with a current one as the default. Browser profiles tie the account to where the work happens. This design follows the second: the assistant is the profile, and its login is the account.

## 2. Why a design doc

What decides the account was not obvious, and three answers were tried and dropped before this one (A2 to A4). A wrong answer does not show as an error: the work gets done, on the wrong subscription. Dropping the single key also changes the settings in a way that the pipeline cannot roll back.

## 3. Goals and non-goals

Goals:

- G1. A session runs only with the Kiro key of the login that launched it.
- G2. A login is all there is to an account. Nothing is named, listed or chosen.
- G3. Without a key, nothing runs.
- G4. An engine is given nothing of another login: no key, no credentials that can read one, no files another engine left behind.
- G5. A person gives their login its key in the browser, as part of connecting an assistant. That takes no AWS access and no deploy.

Non-goals:

- N1. **More sessions than one subscription allows.** Keys are never pooled. A login at its limit is refused, whatever room the others have.
- N2. **Several keys for one login.** An assistant that needs another account signs in with another login.
- N3. **Opening kiro-remote to other people.** Logins stay invited, and the subscriptions are the owner's. Anyone else deploys their own.
- N4. **Moving a session to another login.** It is deleted and launched again.
- N5. **Isolation in IAM.** The functions that start engines can read every login's key (A8).

## 4. Overview

Each login's Kiro key is a secret named after its user id. The bridge reads the session's `createdBy`, fetches the secret of that name, and starts the engine with it, in an empty directory and with a fixed list of variables. When it cannot read that secret, nothing runs and the session says so.

The key gets there when an assistant is connected. After the sign-in, one page says which assistant is about to be connected as which login, and asks for the Kiro key when that login has none. The next connection of the same login is one click.

There is no setting. `KIRO_API_KEY_SECRET_ARN` goes away and nothing replaces it.

```mermaid
flowchart LR
    person["Person connecting<br/>an assistant"] -->|"signs in, pastes the key once"| cb["Connect page<br/>writes keys, cannot read them"]
    cb --> keys[("One secret<br/>per login")]
    assistant["Assistant<br/>signed in as login W"] --> api["API<br/>createdBy, as today"]
    api --> fifo[["Command queue"]] --> bridge["Bridge<br/>reads the key of createdBy"]
    keys --> bridge --> kiro["Kiro account of W"]
```

**The weakest part** is that nothing can tell whether the key pasted for a login is the one that was meant. The connect page shows the login and the assistant, and that is all it can do. With the wrong key, everything works and bills the wrong subscription, and the reconcile closes open sessions that the new key cannot see. The proof that it is right is one session per login, seen in the right Kiro Web console after its key is entered.

## 5. Detailed design

### 5.1 Connecting an assistant

Today the browser goes from the assistant to the OAuth facade, to the sign-in at Cognito, and back through `/oauth/callback` to the assistant. Cognito keeps a browser signed in for an hour, so an assistant connected within that hour gets the login that was used last, without a word. Its work would then run on the wrong subscription.

A **connect page** goes between the sign-in and the assistant, for every connection:

> **Connect Claude**
> as work@example.com
>
> Sends you on to **claude.ai**
>
> Kiro key: none yet `[ ksk_…            ]`
>
> `[ Connect ]`    Not you? Sign out

For a login that has a key, the page says when it was stored, and the field is there to replace it. **Connect** stores the key if one was entered and finishes the connection. A login without a key cannot be connected.

So one page does four things: it shows the login before anything is connected, asks for the key, replaces it later, and shows which application gets access. An application chooses its own name, so the address it sends the browser to stands apart from the name, in a sentence of its own. There is no other place to enter a key. An assistant that needs a new key, or that was connected before this existed, is connected again.

```mermaid
sequenceDiagram
    participant B as Browser
    participant F as Facade
    participant C as Cognito
    participant S as Secrets Manager
    B->>F: connect the assistant
    F->>C: sign in, or go on with the browser's session
    C->>F: signed in
    F->>S: does this login have a key, and since when?
    F-->>B: connect page
    B->>F: Connect, with a key if one was entered
    F->>S: store the key
    F->>C: once more, now without a question
    C->>F: fresh tokens
    F-->>B: on to the assistant
```

**Why Cognito twice.** The first round only tells who is there; its tokens are thrown away. Someone may look for a key for ten minutes, and tokens that waited all that time would have used up most of their 15 minutes. The second round uses the browser's session. The facade goes on only if it is the login that was on the page; for any other it shows the page again.

**Not you?** The link ends the browser's session at Cognito and shows "Signed out. Connect the assistant again." Nothing is carried over, so nothing can get mixed up.

**What protects the page.**

- A cookie for each sign-in ties it to the browser that started it, from the first request to the last. Without it, someone could sign in as themselves, stop halfway, and send the owner a page that stores the owner's key for a stranger. Two sign-ins at once have a cookie each.
- What the page needs is kept on the server for 10 minutes and is used up by a successful Connect. A reload, a key that does not look like one (`ksk_…`), or a failure to store it leaves the page as it was.
- The page cannot be framed, runs no script and is not cached. A key is never logged and never shown again.

The key goes from the browser to the facade and never through an assistant or a model. Whether Kiro accepts it shows at the first session. The CLI waits 5 minutes for its sign-in today; that becomes 15.

### 5.2 From session to engine

For every command (launch, follow-up, wake, catch-up, reconcile and delete) the bridge takes the login from the session record. It does not use the user id that the command carries too.

Each engine gets a new, empty directory for its home, Kiro home, working and temporary files. It is deleted when the engine stops, and what a crash left behind is deleted before the next one starts. A remote session needs no local state, so nothing is lost. The engine gets a fixed list of variables instead of everything the function has: those of the image smoke, the temporary directory, the engine's log level, and `PATH`, `LANG` and `TZ`. That closes issue `gte8pc82`.

**When the key cannot be read,** no engine starts and there is no fallback. The reason makes no difference: no secret, a deleted one, or Secrets Manager not answering after the SDK's own retries. The bridge finds out before it changes anything about the session.

| Command         | What happens                                                |
| --------------- | ----------------------------------------------------------- |
| Launch          | The session fails                                           |
| Follow-up, wake | The turn fails                                              |
| Catch-up        | Tries again until its 6 hours are over, then the turn fails |
| Reconcile       | Leaves the session alone                                    |
| Delete          | Closes the record. The session may remain in Kiro           |

Launches and turns say "no Kiro key could be read for this login" in the session's event log, and that connecting the assistant again asks for one. The price of one rule is paid in an outage of Secrets Manager: a prompt sent then has to be sent again, and a GitHub wake is used up. The alternative, putting the command back on the queue, holds up everything behind it for that session.

The reconcile row matters most. Asked with another login's key, Kiro answers that the session does not exist, and the bridge would close the record of a session that is still there.

The API accepts a launch by a login without a key, and the session then fails within seconds. Refusing it in the call would be kinder, but the API would have to know which keys exist, and today it knows nothing about them.

### 5.3 Where the key is kept

A login's key is the secret `kiro-remote/kiro-api-key/<user id>`. The user id is the Cognito `sub`, which a session stores as `createdBy` and which never changes.

The function behind `/oauth/callback`, which has a role of its own today, also serves the connect page. It may create these secrets, replace their value, and see whether one exists and since when. It cannot read one. The consumer and the catch-up function may read them. The API can do neither.

The bridge reads the key for every command and keeps none, so a new key applies to the next one. Deleting the secret takes a key away. A deleted secret keeps its name for up to 30 days, so storing a key restores it first and then replaces the value. If the second step fails, the page says that the old key is active again and stays open.

A login that is deleted and invited again is a new login with a new id. It is asked for its key when an assistant is connected, and it does not see the old login's sessions, as today.

### 5.4 Capacity and capabilities

The limit of 10 sessions already counts per login. The consumer's reserved concurrency is 10 for all logins together, so one login's ten running turns would hold up another's. It becomes 30, enough for three logins, and stays an option of the construct. The deployment does not know how many logins there are, so the number is a choice and not derived.

`CONFIG#CAPS` describes the engine in the image. Its publisher starts an engine, makes one `initialize` call and stops. That call answers without a valid key, so the publisher gets a dummy one. The answer has to be the same as with a real key, which was compared once while this was built (KA-12): the engine of kiro-cli 3.1.0 gave the same answer with a dummy key as the deployed one with the real key. Today's published answer lists no models and no modes, so there is little in it that could depend on an account.

### 5.5 Pull requests

GitHub wakes a session for the pull requests linked to it, and a wake runs a turn with the key of the session's login. Today a session links every pull request whose address appears in its output, if the repository is one of its own and the pull request is newer than the session. Two logins that work on one repository make that a way around the isolation: a `gh pr list` in a work session links the pull request that a hobby session just opened, and its reviews then run on work.

The agent already writes `Kiro-Remote-Session: <id>` in the pull requests it opens, because the launch prompt asks for it (`GITHUB_PR_TRAILER=on`, the default). The harvest will link a pull request only when that line names the session itself.

A pull request whose agent forgot the line is then linked to nobody and wakes nobody, until it is linked by hand. That is the right way round: a missing wake shows, and work on the wrong subscription does not. With `GITHUB_PR_TRAILER=off` there is no line to go by and the harvest works as today, which fits a deployment with one login only.

### 5.6 The break

`KIRO_API_KEY_SECRET_ARN` is removed from the settings, the construct and the bridge. So are the empty secret that the construct creates without it, and the plain `KIRO_API_KEY` variable. In the pipeline two checks go with it: the preflight that the secret exists, and the smoke check that fails unless the functions name exactly one key secret. No code for the single key remains.

- **The login of today** has no key until an assistant is connected again with it after the deploy, and the key is pasted on the page. Until then its sessions run nothing, and a GitHub wake that arrives in between is used up.
- **Its sessions** go on, if it gets the key they were launched with. Nothing is converted: they have `createdBy` already.
- **Running turns.** A turn that has detached is followed by the version of the function that started it, with the old secret, which it may no longer read after the deploy. The session then stays `running` until it is deleted. So `kiro_list_sessions` should show nothing running before the merge. A wake that starts a turn in between is the same case, with the same way out.
- **Connected assistants** stay signed in as the login they have. One that is meant for another account is connected again with that login.

**There is no way back through the pipeline.** Its rollback deploys the last good commit with the settings of the new one, which no longer include `KIRO_API_KEY_SECRET_ARN`, so that commit does not synthesize. If CloudFormation fails the deploy, it restores the old version itself. If a smoke check fails after the deploy, the new version stays and the pipeline is frozen. The way out is a fix, or `deploy.sh` by hand from the old commit with the old `deploy.env`.

The rollback would work if `deploy.toml` kept the old entry, unused, until the first good deploy, and a second change then removed it. That was left out: the old setup would stay behind for a while, to protect one deploy that its only user starts and watches.

## 6. Requirements

| Id    | Requirement                                                                                                           |
| ----- | --------------------------------------------------------------------------------------------------------------------- |
| KA-1  | An engine for a session MUST start only with the key stored for the session's `createdBy`                             |
| KA-2  | The bridge MUST take the login from the session record and not from the command                                       |
| KA-3  | A command whose key cannot be read MUST NOT start an engine                                                           |
| KA-4  | The bridge MUST read the key before it changes anything about the session                                             |
| KA-5  | A launch or turn whose key cannot be read MUST fail at once and say so in the session's event log                     |
| KA-6  | The reconcile MUST NOT close a session whose key cannot be read                                                       |
| KA-7  | Deleting a session whose key cannot be read MUST close its record                                                     |
| KA-8  | A changed or deleted key MUST apply to the next command without a deploy                                              |
| KA-9  | Every engine MUST start in a new, empty directory for home, Kiro home, working and temporary files                    |
| KA-10 | An engine MUST get only variables from a fixed list, without the function's AWS credentials                           |
| KA-11 | Functions other than the consumer and the catch-up MUST NOT be able to read a key, the one that stores it included    |
| KA-12 | The caps publisher MUST publish the same capabilities without a real Kiro key as with one                             |
| KA-13 | A login at its session limit MUST be refused, whatever room other logins have                                         |
| KA-14 | The consumer MUST reserve 30 concurrent executions unless the construct is told otherwise                             |
| KA-15 | With the trailer on, the harvest MUST NOT link a pull request unless its `Kiro-Remote-Session` line names the session |
| KA-16 | The app MUST synthesize without any setting about Kiro keys                                                           |
| KA-17 | The pipeline's checks MUST pass on a deployment without `KIRO_API_KEY_SECRET_ARN`                                     |
| KA-18 | Every new connection MUST show the connect page before the assistant gets a code                                      |
| KA-19 | The connect page MUST show the login's email address, the application's name and the host it sends the browser to     |
| KA-20 | A login without a key MUST NOT be connected                                                                           |
| KA-21 | A login with a key MUST be able to connect without entering one                                                       |
| KA-22 | The connect page MUST store a key only for the login that it shows                                                    |
| KA-23 | The assistant MUST get tokens only for the login that the page showed                                                 |
| KA-24 | The facade MUST refuse a callback or a Connect from a browser that did not start that sign-in                         |
| KA-25 | Two sign-ins in one browser at the same time MUST NOT affect each other                                               |
| KA-26 | The connect page MUST expire after 10 minutes                                                                         |
| KA-27 | A successful Connect MUST NOT work a second time                                                                      |
| KA-28 | A reload, a malformed key or a failure to store one MUST leave the connect page usable                                |
| KA-29 | "Not you?" MUST end the browser's session at Cognito                                                                  |
| KA-30 | A key MUST NOT appear in a log, in an address or in a page after it was entered                                       |
| KA-31 | Storing a key MUST work for a login whose secret was deleted                                                          |
| KA-32 | `kiro-remote login` MUST wait 15 minutes for the sign-in                                                              |

## 7. Worked examples

**One repository, two logins.** The assistant at work (login W) and the one at home (login H) both launch on `aws/aws-cdk`, with the same arguments.

- Result: two sessions. The engine of the first started with the secret `kiro-remote/kiro-api-key/W`, that of the second with `kiro-remote/kiro-api-key/H`. `kiro_list_sessions` shows each assistant only its own session.

**A new login.** `work@example.com` is invited. The assistant at work is connected, and the person signs in with that address.

- Result: the page says "Connect Claude as work@example.com", that it sends the browser on to claude.ai, and asks for the Kiro key. After Connect the assistant is connected, and its first session runs with that key. A second assistant connected with the same login shows the page without asking for a key.

**The browser remembers another login.** The person connected the assistant at home as `me@example.com` half an hour ago, and now connects the one for work in the same browser.

- Result: Cognito asks nothing, and the page says "as me@example.com". The person chooses "Not you?", connects again and signs in as `work@example.com`. Nothing was connected or stored for `me@example.com`.

**The page is closed.** The person closes the page without choosing Connect.

- Result: the assistant is not connected and nothing is stored.

**A sign-in from someone else.** A stranger with a login of their own stops halfway and sends the owner the address.

- Result: the owner's browser has no cookie for that sign-in. The facade answers with an error page, without a field for a key.

**A key is deleted while a session is idle.** The secret of W is deleted. The reconcile runs, then a follow-up is sent, then the session is deleted.

- Result: the reconcile starts no engine and the session stays `idle`. The follow-up's turn fails with "no Kiro key could be read for this login". The delete closes the record. In Kiro the session is still there. Sessions of H are not affected.

**A prompt during an outage.** Secrets Manager does not answer for five minutes. A follow-up is sent to an idle session in that time, and the same follow-up again afterwards.

- Result: the first turn fails with "no Kiro key could be read for this login" and the session stays `idle`. The second turn runs.

**A pull request seen by the wrong session.** A session of H opens `me/tool#7` with the line `Kiro-Remote-Session: H1`. A session of W on `me/tool` prints the address of #7 before the turn of H1 has ended.

- Result: the session of W does not link #7. H1 does, and a review on #7 wakes H1. Without the line, neither session links #7.

## 8. Alternatives considered

| Alternative                                                   | For                                                                           | Why not                                                                                                                                                                                    |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A1. Do nothing: one deployment per subscription               | The strongest isolation there is, with no new code                            | Three stacks, user pools, GitHub Apps, domains and pipelines to run and upgrade for one person                                                                                             |
| A2. The repository decides                                    | Nothing to choose, and the map is one reviewed setting                        | A repository does not belong to one account: contributions to aws-cdk or projen are made for any of them                                                                                   |
| A3. Every launch names the account                            | Explicit, and one assistant could use several accounts                        | One more argument on every launch, and an agent can name the wrong one. Each assistant only ever uses one                                                                                  |
| A4. Named accounts in a setting, each with a login            | The whole mapping is in one place, and the synth can check it for shared keys | The name repeats what the login says already. Every new key needs a deploy, and the first deploy has no user ids to list                                                                   |
| A5. The address decides: an assistant connects to `/mcp/work` | No second login, and the account is visible in the assistant's settings       | The token is the same for every address, so an assistant can reach the other accounts' sessions                                                                                            |
| A6. The owner stores keys with a script                       | No page that receives keys, and nothing public writes one                     | It takes AWS access, the repository and a user id to connect an assistant, and it can be forgotten                                                                                         |
| A7. Force a new sign-in for every connection                  | The person always chooses the login                                           | Cognito's `/logout` drops everything that says which connection to go on with, and `prompt=login` is not documented to accept another login. It also still does not show who got connected |
| A8. One consumer, catch-up function and queue per login       | IAM keeps the keys apart, so a bug in the bridge cannot mix them              | Functions and queues for each login, and a deploy to add one. All keys have one owner, so a mix-up bills wrongly but leaks nothing out                                                     |
| A9. Keys in DynamoDB, encrypted with KMS                      | One read with the session, and no cost per secret                             | Encryption, rotation and access logs to build, which Secrets Manager has. Worth it for many users, not for three keys                                                                      |

## 9. Cross-cutting concerns

- **Security.** The connect page is public and can store a key. It cannot read one, and it stores one only for the login it shows, in the browser that started the sign-in. Showing the application also closes a gap that exists today: anyone can register an OAuth client, and a link to it would hand over access without a question. A bug in the bridge could still use the wrong key, because its role reads all of them. KA-1 to KA-6 guard against that, with a test for every command that starts an engine. The engine runs as the same operating system user as the bridge and could read its memory and files: this keeps accounts from mixing by accident and is not a sandbox.
- **Privacy.** The logs hold prompts of all logins, for the one owner of them all. Showing the email address needs the `email` scope at Cognito, so the ID token that an assistant receives contains it from then on.
- **GitHub.** The App and `GET /v1/github/unmatched` are shared by all logins: they show pull request activity, not sessions.
- **Observability.** The bridge logs the user id and the reason when a key cannot be read. It never logs a key. The pipeline no longer checks that a key exists: a login without one shows at its first launch.
- **Agent use.** No tool changes, and no tool takes a key. The message about a missing key says what the person has to do, so an agent can pass it on.
- **Cost.** One secret per login, and 30 reserved executions out of the region's Lambda quota, which has to have room for them.

## 10. Open questions

None. What came up is decided above and in ADR `a1c1q43y`.
