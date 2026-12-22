/**
 * KiroRemoteAuth: a standalone, reusable CDK construct for the Cognito side of
 * the OAuth facade.
 *
 * It provisions:
 *   - a Cognito user pool that is admin invite-only (self-sign-up OFF) with
 *     passkey (WebAuthn) sign-in using the newer managed-login experience.
 *     Email one-time codes are enabled ONLY so an invited user can bootstrap
 *     their first passkey; passwords are never issued (see below). There is no
 *     separately-required MFA step: a passkey login is already multi-factor
 *     (possession + required user verification), which Cognito treats as
 *     mutually exclusive with requiring MFA on top of a passkey first factor,
 *   - a resource server whose identifier is the canonical MCP URL
 *     (https://<host>/mcp) with scopes sessions:read / sessions:write /
 *     sessions:delete,
 *   - ONE public, no-secret facade app client (authorization_code + PKCE,
 *     /oauth/callback as the only callback URL, 15 min access tokens, 30 day
 *     rotating refresh tokens, token revocation enabled),
 *
 * Pre-registered clients ({name, callbackUrls}) get NO Cognito app client: the
 * facade always authorizes against the single facade client above, and a
 * pre-registered client only exists as an allow-list the facade checks (its
 * logical client_id and exact redirect URIs, see {@link PreRegisteredClientProps}).
 *
 * The REST/MCP wiring (Lambdas, API Gateway) is assembled in packages/cdk
 * (FEAT-007); this construct exposes the user pool, resource server, scopes,
 * and client ids that stack needs.
 */

import { Duration, Stack } from "aws-cdk-lib";
import {
  AccountRecovery,
  CfnManagedLoginBranding,
  FeaturePlan,
  type ManagedLoginVersion,
  Mfa,
  OAuthScope,
  PasskeyUserVerification,
  ResourceServerScope,
  UserPool,
  type UserPoolClient,
  type UserPoolDomain,
  type UserPoolEmail,
  type UserPoolResourceServer,
} from "aws-cdk-lib/aws-cognito";
import { Construct } from "constructs";

/**
 * A pre-registered public client. It is a facade-side allow-list entry only,
 * with no Cognito app client of its own: the client presents `name` as its
 * `client_id` at /oauth/authorize, may use only the exact `callbackUrls` as
 * `redirect_uri`, and is authorized against the facade client like any other.
 */
export interface PreRegisteredClientProps {
  /** Logical name, presented by the client as its `client_id`. */
  name: string;
  /** Exact redirect URIs the client may use. */
  callbackUrls: string[];
}

export interface KiroRemoteAuthProps {
  /**
   * The facade's public origin WITHOUT a trailing slash, e.g.
   * "https://kiro.example.com". Used to derive the resource-server identifier
   * (<host>/mcp) and the facade callback URL (<host>/oauth/callback).
   */
  publicBaseUrl: string;

  /**
   * Prefix for the Cognito-hosted managed-login domain (the
   * `<prefix>.auth.<region>.amazoncognito.com` subdomain).
   */
  cognitoDomainPrefix: string;

  /**
   * Optional passkey relying-party id override. Defaults to the managed-login
   * domain host (<prefix>.auth.<region>.amazoncognito.com), which is what
   * passkey registration needs when no custom domain is used. Set it to the
   * fully-qualified custom domain when the pool is served from one.
   */
  passkeyRelyingPartyId?: string;

  /**
   * Email sender for the pool, e.g. `UserPoolEmail.withSES({ fromEmail, ... })`.
   * Cognito does not deliver email OTP (the invitee's bootstrap sign-in) or
   * MFA codes through its default sender, so SES is needed for the email-code
   * bootstrap to work in a deployed pool. Defaults to Cognito's sender.
   */
  email?: UserPoolEmail;
}

/** The resource-server scopes exposed by the facade. */
export interface FacadeScopes {
  read: ResourceServerScope;
  write: ResourceServerScope;
  delete: ResourceServerScope;
}

export class KiroRemoteAuth extends Construct {
  /** The Cognito user pool. */
  readonly userPool: UserPool;
  /** The Cognito-hosted managed-login domain. */
  readonly managedLoginDomain: UserPoolDomain;
  /** The MCP resource server (identifier = <host>/mcp). */
  readonly resourceServer: UserPoolResourceServer;
  /** The canonical MCP resource identifier used as the RFC 8707 audience. */
  readonly mcpResourceIdentifier: string;
  /** The resource-server scopes. */
  readonly scopes: FacadeScopes;
  /** The single public, no-secret facade app client. */
  readonly facadeClient: UserPoolClient;

  constructor(scope: Construct, id: string, props: KiroRemoteAuthProps) {
    super(scope, id);

    const base = props.publicBaseUrl.replace(/\/+$/, "");
    this.mcpResourceIdentifier = `${base}/mcp`;
    const callbackUrl = `${base}/oauth/callback`;
    // Return URL for the Cognito passkey-add page (served by the API; no code exchange).
    const passkeyAddedUrl = `${base}/passkeys/added`;

    // Passkeys are bound to the relying-party id. Build it from the prefix and
    // region directly (not from the domain resource) to avoid a dependency
    // cycle between the pool and its domain.
    const relyingPartyId =
      props.passkeyRelyingPartyId ??
      `${props.cognitoDomainPrefix}.auth.${Stack.of(this).region}.amazoncognito.com`;

    this.userPool = new UserPool(this, "UserPool", {
      // Invite-only: only administrators can create users (AllowAdminCreateUserOnly).
      selfSignUpEnabled: false,
      // Passkeys require the Essentials feature plan.
      featurePlan: FeaturePlan.ESSENTIALS,
      // MFA stays OFF. Cognito rejects requiring MFA on top of a passkey
      // first-auth factor ("Cannot set WebAuthn factor configuration to
      // SINGLE_FACTOR if MFA is required and WebAuthn is an allowed first auth
      // factor"), because a passkey login is already multi-factor (possession
      // + required user verification below).
      mfa: Mfa.OFF,
      // Allowed first factors: passkey for every sign-in, email OTP only to let
      // an invited user bootstrap the first passkey. Cognito requires
      // `password` to remain true and offers no way to remove it, so it is
      // neutralised instead: scripts/invite-user.sh sets a random, discarded
      // permanent password right after admin-create-user, and account recovery
      // is NONE so "forgot password" cannot be used to set a known one.
      signInPolicy: {
        allowedFirstAuthFactors: { password: true, passkey: true, emailOtp: true },
      },
      accountRecovery: AccountRecovery.NONE,
      // Require user verification (biometric/PIN) on the passkey. This is the
      // second factor inherent to the passkey and does not conflict with MFA.
      passkeyUserVerification: PasskeyUserVerification.REQUIRED,
      passkeyRelyingPartyId: relyingPartyId,
      // The steps, in the order an invited person meets them (docs/users.md). A
      // sign-in starts from the assistant, never from a page on this host;
      // packages/cdk/src/invitation.test.ts holds every address here to that.
      // Cognito requires {username} and {####} in both texts. The temporary
      // password is invalidated by the invite script right after the user is
      // created. Limits: 20,000 characters for the email, 140 for the SMS.
      userInvitation: {
        emailSubject: "You are invited to kiro-remote: connect your assistant",
        emailBody: [
          `<p>You have been invited to kiro-remote ({username}). It lets your AI assistant start and follow Kiro coding sessions.</p>`,
          `<ol>`,
          `<li><b>Connect your assistant.</b> In its settings, add this address as a connector (also called an MCP server): ${this.mcpResourceIdentifier}<br>`,
          `The address is for the assistant, not a page to open. If you use the kiro-remote command line, run <code>kiro-remote login</code> instead.</li>`,
          `<li><b>Sign in.</b> Your browser opens a sign-in page. Enter the email address above, choose the email code, and type the code that arrives. There is no password.</li>`,
          `<li><b>Enter your Kiro API key.</b> The page after the sign-in asks for it, and waits 10 minutes. Get the key from https://app.kiro.dev under API Keys, paste it and choose Connect.</li>`,
          `<li><b>Add a passkey</b> to sign in without a code from then on. The sign-in does not offer it, so open this page yourself, in the same browser and within an hour of signing in: ${base}/passkeys/add</li>`,
          `</ol>`,
          `<p>Ignore the temporary password {####}: it is disabled and cannot be used.</p>`,
        ].join("\n"),
        smsMessage:
          "kiro-remote invite for {username}: connect your assistant and sign in with an emailed code. Password {####} is disabled.",
      },
      email: props.email,
      signInCaseSensitive: false,
    });

    // Managed login (newer experience) served from a Cognito prefix domain.
    this.managedLoginDomain = this.userPool.addDomain("ManagedLoginDomain", {
      cognitoDomain: { domainPrefix: props.cognitoDomainPrefix },
      managedLoginVersion: 2 as ManagedLoginVersion,
    });

    const readScope = new ResourceServerScope({
      scopeName: "sessions:read",
      scopeDescription: "Read sessions, turns, and events",
    });
    const writeScope = new ResourceServerScope({
      scopeName: "sessions:write",
      scopeDescription: "Launch, prompt, steer, cancel, and configure sessions",
    });
    const deleteScope = new ResourceServerScope({
      scopeName: "sessions:delete",
      scopeDescription: "Delete sessions",
    });
    this.scopes = { read: readScope, write: writeScope, delete: deleteScope };

    this.resourceServer = this.userPool.addResourceServer("McpResourceServer", {
      identifier: this.mcpResourceIdentifier,
      // The friendly name must match ^[\w\s+=,.@-]+$ (no scheme separators).
      userPoolResourceServerName: "kiro-remote-mcp",
      scopes: [readScope, writeScope, deleteScope],
    });

    const oauthScopes = [
      OAuthScope.OPENID,
      // The connect page shows which login is about to be connected.
      OAuthScope.EMAIL,
      OAuthScope.resourceServer(this.resourceServer, readScope),
      OAuthScope.resourceServer(this.resourceServer, writeScope),
      OAuthScope.resourceServer(this.resourceServer, deleteScope),
    ];

    this.facadeClient = this.userPool.addClient("FacadeClient", {
      generateSecret: false,
      authFlows: { user: true, userSrp: false, adminUserPassword: false, custom: false },
      oAuth: {
        flows: { authorizationCodeGrant: true, implicitCodeGrant: false },
        callbackUrls: [callbackUrl, passkeyAddedUrl],
        // Where the connect page's "Not you? Sign out" ends.
        logoutUrls: [`${base}/oauth/signed-out`],
        scopes: oauthScopes,
      },
      accessTokenValidity: Duration.minutes(15),
      refreshTokenValidity: Duration.days(30),
      // Non-undefined grace period enables refresh-token rotation.
      refreshTokenRotationGracePeriod: Duration.seconds(0),
      enableTokenRevocation: true,
      preventUserExistenceErrors: true,
    });

    // Managed Login v2 refuses to render the hosted login page unless a
    // branding style exists for the client (otherwise the page shows "Login
    // pages unavailable"). The CDK domain with `managedLoginVersion: 2` does
    // NOT auto-create one, so provision a default (Cognito-provided) branding
    // for the facade client. `useCognitoProvidedValues: true` applies the default
    // styling with no custom design work.
    this.addManagedLoginBranding("FacadeClientBranding", this.facadeClient);
  }

  /**
   * Provision a default (Cognito-provided) Managed Login v2 branding style for
   * an app client. Managed Login v2 will not render the hosted login page
   * unless a branding style exists for the client. Depends on the managed
   * login domain so the branding is created after the domain exists.
   */
  private addManagedLoginBranding(id: string, client: UserPoolClient): void {
    const branding = new CfnManagedLoginBranding(this, id, {
      userPoolId: this.userPool.userPoolId,
      clientId: client.userPoolClientId,
      useCognitoProvidedValues: true,
    });
    branding.node.addDependency(this.managedLoginDomain);
  }
}
