/**
 * CDK assertion test for KiroRemoteAuth. Confirms the construct synthesizes a
 * user pool (self-sign-up off, passwordless passkey-first), a resource server with the three
 * scopes, a public no-secret facade client with the right token lifetimes and
 * the single callback URL, and nothing else (no app client per pre-registered client). Full stack
 * assembly + cdk-nag run in FEAT-007; here we only assert the resource graph.
 */

import { App, Stack } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { describe, expect, test } from "vitest";
import { KiroRemoteAuth } from "./construct.ts";

function synth(): Template {
  const app = new App();
  const stack = new Stack(app, "TestStack");
  new KiroRemoteAuth(stack, "Auth", {
    publicBaseUrl: "https://kiro.example.com",
    cognitoDomainPrefix: "kiro-remote-test",
  });
  return Template.fromStack(stack);
}

describe("KiroRemoteAuth", () => {
  const template = synth();

  test("creates a passwordless passkey-first user pool with self sign-up off", () => {
    template.hasResourceProperties("AWS::Cognito::UserPool", {
      AdminCreateUserConfig: { AllowAdminCreateUserOnly: true },
      // No separately-required MFA step (the passkey is inherently multi-factor).
      MfaConfiguration: "OFF",
      // Passkey (WebAuthn) is an allowed first-auth factor.
      Policies: Match.objectLike({
        SignInPolicy: { AllowedFirstAuthFactors: Match.arrayWith(["WEB_AUTHN"]) },
      }),
    });
  });

  test("is invite-only with a passkey-first factor set and the invite template", () => {
    template.hasResourceProperties("AWS::Cognito::UserPool", {
      AdminCreateUserConfig: Match.objectLike({
        AllowAdminCreateUserOnly: true,
        InviteMessageTemplate: Match.objectLike({
          EmailMessage: Match.stringLikeRegexp("https://kiro\\.example\\.com/passkeys/add"),
        }),
      }),
      Policies: Match.objectLike({
        SignInPolicy: {
          AllowedFirstAuthFactors: Match.arrayEquals(["PASSWORD", "EMAIL_OTP", "WEB_AUTHN"]),
        },
      }),
      // No self-service password reset path to set a known password.
      AccountRecoverySetting: {
        RecoveryMechanisms: [{ Name: "admin_only", Priority: 1 }],
      },
    });
  });

  describe("the invitation", () => {
    const [invitation = {}] = Object.values(template.findResources("AWS::Cognito::UserPool")).map(
      (pool) => pool.Properties.AdminCreateUserConfig.InviteMessageTemplate,
    );
    const { EmailMessage, EmailSubject, SMSMessage } = invitation as Record<string, string>;

    test.each([
      ["email", EmailMessage],
      ["SMS", SMSMessage],
    ])("the %s has both placeholders and says the password is disabled", (_, text) => {
      expect(text).toContain("{username}");
      expect(text).toMatch(/password \{####\}.* is disabled/i);
    });

    // https://docs.aws.amazon.com/cognito-user-identity-pools/latest/APIReference/API_MessageTemplateType.html
    test("every text is within Cognito's limit", () => {
      expect(EmailMessage.length).toBeLessThanOrEqual(20_000);
      expect(EmailSubject.length).toBeLessThanOrEqual(140);
      expect(SMSMessage.length).toBeLessThanOrEqual(140);
    });

    test("the email goes from the assistant to the sign-in, the Kiro API key and the passkey", () => {
      const steps = [
        "https://kiro.example.com/mcp",
        "email code",
        "Kiro API key",
        "https://app.kiro.dev",
        "https://kiro.example.com/passkeys/add",
      ].map((step) => EmailMessage.indexOf(step));
      expect(steps).not.toContain(-1);
      expect(steps).toEqual(steps.toSorted((a, b) => a - b));
    });
  });

  test("enables choice-based sign-in (ALLOW_USER_AUTH) on every app client", () => {
    const clients = Object.values(template.findResources("AWS::Cognito::UserPoolClient"));
    expect(clients.length).toBeGreaterThan(0);
    for (const c of clients) {
      const flows = (c.Properties as { ExplicitAuthFlows?: string[] }).ExplicitAuthFlows ?? [];
      expect(flows).toContain("ALLOW_USER_AUTH");
    }
  });

  test("requires passkey user verification and defaults the RP id to the managed-login host", () => {
    const pools = Object.values(template.findResources("AWS::Cognito::UserPool"));
    const rp = JSON.stringify(
      (pools[0]?.Properties as { WebAuthnRelyingPartyID?: unknown } | undefined)
        ?.WebAuthnRelyingPartyID,
    );
    expect(rp).toContain("kiro-remote-test.auth.");
    expect(rp).toContain(".amazoncognito.com");
    template.hasResourceProperties("AWS::Cognito::UserPool", {
      WebAuthnUserVerification: "required",
    });
  });

  test("honours an explicit passkeyRelyingPartyId override", () => {
    const stack = new Stack(new App(), "RpStack");
    new KiroRemoteAuth(stack, "Auth", {
      publicBaseUrl: "https://kiro.example.com",
      cognitoDomainPrefix: "x",
      passkeyRelyingPartyId: "kiro.example.com",
    });
    Template.fromStack(stack).hasResourceProperties("AWS::Cognito::UserPool", {
      WebAuthnRelyingPartyID: "kiro.example.com",
    });
  });

  test("the facade client may ask for the email address and return from Cognito's /logout", () => {
    template.hasResourceProperties("AWS::Cognito::UserPoolClient", {
      AllowedOAuthScopes: Match.arrayWith(["openid", "email"]),
      LogoutURLs: ["https://kiro.example.com/oauth/signed-out"],
    });
  });

  test("creates the MCP resource server with three scopes", () => {
    template.hasResourceProperties("AWS::Cognito::UserPoolResourceServer", {
      Identifier: "https://kiro.example.com/mcp",
      Scopes: Match.arrayWith([
        Match.objectLike({ ScopeName: "sessions:read" }),
        Match.objectLike({ ScopeName: "sessions:write" }),
        Match.objectLike({ ScopeName: "sessions:delete" }),
      ]),
    });
  });

  test("creates a public no-secret facade client with PKCE, one callback, and revocation on", () => {
    template.hasResourceProperties("AWS::Cognito::UserPoolClient", {
      GenerateSecret: false,
      AllowedOAuthFlows: ["code"],
      CallbackURLs: [
        "https://kiro.example.com/oauth/callback",
        "https://kiro.example.com/passkeys/added",
      ],
      EnableTokenRevocation: true,
      AccessTokenValidity: 15,
      RefreshTokenValidity: 43200, // 30 days in minutes
      TokenValidityUnits: Match.objectLike({ AccessToken: "minutes" }),
    });
  });

  test("creates exactly one app client: the facade client", () => {
    // Pre-registered clients are a facade-side allow-list; none gets a Cognito
    // app client (the facade authorizes every client against this one).
    template.resourceCountIs("AWS::Cognito::UserPoolClient", 1);
  });

  test("provisions a default Managed Login v2 branding for the facade client", () => {
    // Managed Login v2 will not render the hosted login page without a branding
    // style for the client, so every client gets a Cognito-provided default.
    const brandings = template.findResources("AWS::Cognito::ManagedLoginBranding");
    const defaults = Object.values(brandings).filter(
      (b) =>
        (b.Properties as { UseCognitoProvidedValues?: boolean }).UseCognitoProvidedValues === true,
    );
    expect(defaults).toHaveLength(1);
    for (const b of defaults) {
      expect((b.Properties as { UserPoolId?: unknown }).UserPoolId).toBeDefined();
      expect((b.Properties as { ClientId?: unknown }).ClientId).toBeDefined();
    }
  });

  test("exposes the resource identifier on the construct", () => {
    const app = new App();
    const stack = new Stack(app, "S2");
    const auth = new KiroRemoteAuth(stack, "A", {
      publicBaseUrl: "https://kiro.example.com/",
      cognitoDomainPrefix: "p",
    });
    expect(auth.mcpResourceIdentifier).toBe("https://kiro.example.com/mcp");
  });
});
