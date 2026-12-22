# Run each login's sessions with its own Kiro key

## Context
One kiro-remote deployment runs every session with one Kiro API key. Its owner has several Kiro subscriptions that are kept apart for tax reasons (hobby, work, open source) and uses a different AI assistant for each, each connected with its own login. A session already stores the login that launched it.

docs/design/kiro-accounts.md is the design. Options considered: one deployment per subscription; the repository decides; every launch names the account; named accounts in a setting, each with a login; an address per account; functions per login; keys in DynamoDB; the owner stores keys with a script; one secret per login, entered while connecting.

## Decision
A login's Kiro key is the secret kiro-remote/kiro-api-key/<user id>. The bridge takes the login from the session's createdBy, reads that secret, and starts the engine with it, in a new, empty directory and with a fixed list of variables, without the function's AWS credentials.

Every connection of an assistant ends on a connect page: it shows the application and the login, asks for the Kiro key when the login has none, and can replace it. Without a key a login is not connected. The function behind the page can store a key and cannot read one. The page also catches the login that the browser remembered from the last time.

Nothing names or lists accounts, and there is no default key. When the key cannot be read, for whatever reason, no engine starts: the turn fails and says so, the reconcile leaves the session alone, and a delete closes the record. A pull request is linked from a session's output only when it names that session.

KIRO_API_KEY_SECRET_ARN is removed and nothing replaces it. This is a breaking change: no code for the single key remains.

## Scope
packages/bridge (which key, directories and variables an engine gets); the secret grants, KIRO_API_KEY_SECRET_ARN and the reserved concurrency in packages/cdk, packages/pipeline, scripts/deploy.sh and deploy.toml; the sign-in and the key page in packages/auth and packages/api; the harvest in packages/github.

## Consequences
- A key is entered and changed without a deploy and without AWS access.
- Every new connection takes one more click, and changing a key means connecting an assistant again.
- A public page receives keys, so each sign-in is bound to the browser that started it.
- Each subscription needs a login with an email address of its own.
- Nothing can check that the key entered for a login is the one that was meant, and the pipeline no longer checks that a key exists.
- A pull request that does not name its session wakes nobody until it is linked by hand.
- A prompt sent while Secrets Manager does not answer fails and has to be sent again.
- The isolation is enforced by code: the functions that start engines can read every login's key.
- Sessions from before go on when their login gets the key they were launched with.
- The pipeline cannot roll this change back, because the commit before it needs the setting that is gone.
