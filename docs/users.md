# Registering a user

**Yes, a user is required.** Every `/v1/*` REST call and every MCP request needs a
Cognito OAuth access token, and you can only get one by signing in as a user in
the pool.

The Cognito user pool is **invite-only** (self-sign-up OFF, admin-create-user
only) and users sign in with a **passkey** (WebAuthn, user verification
required). There is no public signup endpoint, so **you**, the operator, invite
users with [`scripts/invite-user.sh`](../scripts/invite-user.sh). No password is
ever issued to anyone.

How it works, and what Cognito does and does not enforce:

- **Allowed first factors** are `PASSWORD`, `EMAIL_OTP` and `WEB_AUTHN`.
  Cognito requires `PASSWORD` to stay enabled and offers no way to remove it.
  The invite script therefore replaces the emailed temporary password with a
  random 64+ character permanent password that is never shown or stored, and the
  pool disables account recovery so "forgot password" cannot set a known one.
  Net effect: no one knows a password, but the password factor is not switched
  off in Cognito.
- **Email code** is enabled only so an invitee can bootstrap their first
  passkey. Cognito does not offer "email code until a passkey exists", so this
  factor stays usable afterwards too; it is also the recovery path (below).
  Anyone who controls the invitee's mailbox can therefore sign in with the email
  code. Passkey-only is **not** enforced server-side: Cognito's pre-authentication
  and pre-token-generation triggers do not expose which factor was used, so no
  trigger can reject non-passkey logins. See [SECURITY.md](../SECURITY.md).
- **MFA is `OFF`**, deliberately. Cognito rejects requiring MFA when passkey is
  an allowed first factor, because a passkey sign-in is already multi-factor
  (possession plus required biometric/PIN).
- The **passkey relying-party id** defaults to the managed-login host
  `<cognitoDomainPrefix>.auth.<region>.amazoncognito.com`, so registration works
  without a custom domain. Passkeys are bound to it: changing the prefix or
  region invalidates existing passkeys.

The steps below take a user from invitation to passkey sign-in:

```mermaid
flowchart TD
    invite["Operator runs scripts/invite-user.sh"] --> created["Cognito creates the user;<br/>the script sets a random password and discards it"]
    created --> email["The user gets the invitation email"]
    email --> login["The user connects an assistant to /mcp<br/>or runs kiro-remote login"]
    login --> otp["Managed login: sign in with an email code"]
    otp --> key["Connect page: enter the Kiro API key"]
    key --> add["Open /passkeys/add and register a passkey"]
    add --> added["/passkeys/added confirms it"]
    added --> later["Later sign-ins use the passkey"]
    later -.->|"lost passkey or new device"| otp
```

## 1. Find the user pool id

The easiest way is to read the stack's named CloudFormation outputs (see
[deploy.md](./deploy.md#6-find-the-resource-identifiers-youll-need)): the
`UserPoolId` output is the pool id, and the `FacadeClientId` output is the public
facade app client id you need for the managed-login branding fix below.

```bash
aws cloudformation describe-stacks --stack-name KiroRemoteStack \
  --query 'Stacks[0].Outputs'
```

Alternatively, read the resources directly:

```bash
aws cloudformation list-stack-resources --stack-name KiroRemoteStack \
  --query "StackResourceSummaries[?ResourceType=='AWS::Cognito::UserPool']"
```

(The facade client is the `AWS::Cognito::UserPoolClient` resource.) Use the
resulting `<user-pool-id>` (and `<facade-client-id>`) below.

## 2. Invite the user

```bash
./scripts/invite-user.sh you@example.com
# or: pnpm run invite -- you@example.com
```

The script reads `AWS_PROFILE` / `AWS_REGION` from `deploy.env`, looks up the
`UserPoolId` stack output, creates the user (`email_verified=true`, invitation
email sent), and immediately sets a random permanent password that it discards.
If discarding fails it deletes the user again, so a user is never left with the
emailed temporary password. Until the discard step finishes (seconds) the emailed
temporary password is valid; Ctrl-C or SIGTERM also triggers the delete. **Email
codes need SES**: Cognito does not deliver email OTP through its default sender,
so set `SES_FROM_EMAIL` in `deploy.env` (`-c sesFromEmail`, an address verified
in SES in the stack region; see [deploy.md](./deploy.md#3-choose-your-deploy-context))
or the email-code bootstrap will not work. The app clients enable
`ALLOW_USER_AUTH` (choice-based sign-in), which email code and passkey need.

The invitation email has the user's steps, in this order:

1. Connect an assistant: add `<host>/mcp` as a connector (MCP server) in it, or run
   `kiro-remote login`.
2. Sign in with the invited email address and an emailed code. There is no password.
3. Enter the Kiro API key on the page that follows
   ([section 4](#4-connect-an-assistant-and-enter-the-kiro-key)).
4. Add a passkey at `<host>/passkeys/add`, in the same browser and within an hour of
   signing in ([section 3](#3-register-a-passkey-first-sign-in)).

There is no page to sign in on by hand: a sign-in starts from the assistant or from
`kiro-remote login`, and `<host>/` only redirects to the README. The email also says to
ignore the temporary password (Cognito requires that placeholder in the template; it is
invalid once the script finishes).

Do **not** create users with `aws cognito-idp admin-create-user` and
`admin-set-user-password` by hand with a password you choose: that leaves a
known, usable password.

## 3. Register a passkey (first sign-in)

1. Connect your assistant to `<host>/mcp`, or run `kiro-remote login`
   ([section 6](#6-get-a-token)); managed login opens in the browser.
2. Enter your email, choose the **email code** option, and enter the code
   Cognito emails you.
3. Enter your Kiro API key on the page that follows and choose **Connect**
   ([section 4](#4-connect-an-assistant-and-enter-the-kiro-key)).
4. Cognito does **not** prompt admin-created users to register a passkey. Open
   `<host>/passkeys/add` in the same browser and complete the biometric/PIN prompt.
   Cognito keeps a browser signed in for an hour, and the page needs that; later, sign in
   again first. The address redirects to
   `https://<cognitoDomainPrefix>.auth.<region>.amazoncognito.com/passkeys/add` with the
   right `client_id` and `redirect_uri`. Cognito then returns you to
   `<host>/passkeys/added`, a static confirmation page (it is not the OAuth
   callback, which requires a `state`).
5. From then on, choose the passkey option at sign-in.

## 4. Connect an assistant and enter the Kiro key

After every sign-in one page comes before the assistant gets access:

> **Connect Claude**
> as work@example.com
>
> Sends you on to **claude.ai**
>
> Kiro key: none yet `[ ksk_… ]`
>
> `[ Connect ]` Not you? Sign out

- **Check where it sends you.** An application chooses its own name, but not that address.
  If you don't know it, close the page.
- **The first time,** paste the login's Kiro API key (from
  [app.kiro.dev](https://app.kiro.dev) → **API Keys**) and choose **Connect**. A login
  without a key cannot be connected.
- **After that,** the page says since when there is a key. Choose **Connect**, or paste
  another key of the same Kiro account to replace it. With a key of another account the
  login's open sessions are lost ([why](./deploy.md#4-kiro-api-keys)).
- **The wrong login?** Cognito keeps a browser signed in for an hour, so the page can
  show the login you used last. Choose **Not you? Sign out**, connect again and sign in
  as the other one.

The page lasts 10 minutes and works in the browser that started the sign-in.

**Several Kiro subscriptions.** A login's sessions run with its own key and are visible
only to it. Invite one login for each subscription (an address with a plus sign, such as
`me+work@example.com`, is a login of its own) and connect each assistant with the login it
works for. Nothing can tell whether the key you pasted is the one you meant, so launch one
session and look for it in that subscription's Kiro Web console.

## 5. Sign in

Sign in with your passkey through managed login (the Cognito hosted UI). You do
not open the managed-login domain directly; the login flow (via
`kiro-remote login`, see the next step) redirects you to the hosted UI with the
full OAuth parameters, and you are redirected back with a code that is exchanged
for tokens (the requests are shown in
[the sign-in flow](./mcp.md#the-sign-in-flow)).

Managed login is served from:

```
https://<cognitoDomainPrefix>.auth.<region>.amazoncognito.com
```

with the prefix you passed as `-c cognitoDomainPrefix=...` at deploy time.

### Lost passkey / new device

Sign in with the email code and register another passkey at `<host>/passkeys/add`. To remove a lost
passkey, `aws cognito-idp delete-web-authn-credential` needs an access token
carrying `aws.cognito.signin.user.admin`, which `kiro-remote login` tokens do
not have (they carry only `openid`, `email` and the MCP scopes), and Cognito has no
admin-side API for it. This is untested; the dependable path is delete and
re-invite (below). Removing `emailOtp` after enrolment (and redeploying) closes
the mailbox bypass but removes the email-code recovery path. If the mailbox or account is compromised, delete the user
(`aws cognito-idp admin-delete-user`) and re-run the invite script. Note that a
re-created user gets a new `sub`, so sessions created by the old one are no
longer visible to them, and is asked for a Kiro key again.

### "Login pages unavailable"

Managed Login v2 only renders the hosted login page when a branding style exists
for the app client; without one the page shows "Login pages unavailable / Please
contact an administrator" (see
[deploy.md](./deploy.md#6-find-the-resource-identifiers-youll-need)). Fresh
deploys get a default branding automatically — the stack provisions it for the
facade client (the only app client). A pool deployed **before** that
change needs a one-time manual branding creation:

```bash
aws cognito-idp create-managed-login-branding \
  --user-pool-id <user-pool-id> \
  --client-id <facade-client-id> \
  --use-cognito-provided-values \
  --region <region>
```

### "Missing Authentication Token" on the bare auth domain

Visiting the bare managed-login domain directly returns "Missing Authentication
Token". This is **expected** — the root URL is not a page you visit; the hosted
UI only renders at the `/login?...` / `/oauth2/authorize?...` endpoint with the
full OAuth parameters, which `kiro-remote login` constructs for you. Use the CLI
rather than opening the domain by hand.

## 6. Get a token

Once the user exists, obtain an access token with the CLI (the simplest path):

```bash
export KIRO_REMOTE_URL=https://<host>
mise exec -- pnpm --filter @nikovirtala/kiro-remote-mcp exec kiro-remote login
```

The `node packages/mcp/src/cli.ts login` form is equivalent if you prefer to run
the CLI entrypoint directly. (If you manage Node/pnpm yourself, drop the
`mise exec --` prefix.)

This runs the OAuth authorization-code + PKCE flow against the facade, opens
managed login in your browser, and stores the resulting tokens in your OS keychain
(with a `0600` file fallback). Login requests the `openid` and `email` scopes plus the
three fully-qualified session scopes (`<host>/mcp/sessions:read|write|delete`), so
the issued token can call `/v1`. See [rest-api.md](./rest-api.md) and
[mcp.md](./mcp.md) for using the token.

## Scopes

The access token carries one or more of these resource-server scopes, which gate
what you can do:

| Scope             | Grants                                                               |
| ----------------- | -------------------------------------------------------------------- |
| `sessions:read`   | Read sessions, turns, events, permissions, capabilities, models.     |
| `sessions:write`  | Launch, adopt, prompt, steer, cancel, configure, answer permissions. |
| `sessions:delete` | Delete sessions.                                                     |

A session is visible only to the user who created it (its `createdBy` sub).

## Troubleshooting sign-in

- **No invitation email**: check spam; the default Cognito sender is rate
  limited (about 50/day). The user exists once the script succeeds, so you can
  also just ask them to connect an assistant to `<host>/mcp` (or run
  `kiro-remote login`) and request an email code.
- **Passkey registration fails or is not offered**: passkeys are bound to the
  relying-party id (`<prefix>.auth.<region>.amazoncognito.com`), and only a signed-in
  browser can add one. Sign in from the assistant or with `kiro-remote login`, open
  `<host>/passkeys/add` in the same browser within an hour, and use a
  browser/authenticator that supports user verification.
- **Password prompt appears**: managed login still lists the password option
  because Cognito cannot disable it; nobody knows a password, so use the passkey
  or email code instead.

- **"Login pages unavailable"** — the app client has no managed-login branding
  style. Create one with `aws cognito-idp create-managed-login-branding` (see
  [Sign in](#5-sign-in) above). Fresh deploys get this automatically.
- **"Missing Authentication Token" on the bare auth domain** — expected; the root
  URL is not a page. Use `kiro-remote login`, which hits the correct
  `/oauth2/authorize` endpoint with the full OAuth parameters.
- **"no Kiro key could be read for this login"** in a session's events — the login has
  no key, or it was deleted. Connect the assistant again and enter it
  ([above](#4-connect-an-assistant-and-enter-the-kiro-key)).
- **"Nothing to connect here"** — the connect page expired (10 minutes), was used
  already, or was opened in another browser. Start again from the assistant.
- **`403 insufficient_scope` on `/v1`** — your token predates the scope fix and
  lacks the session scopes. Re-run `kiro-remote login` to mint a fresh token that
  carries `sessions:read|write|delete`.
