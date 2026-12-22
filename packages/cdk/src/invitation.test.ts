/**
 * Every address on our own host that an invitation names is one a person can use: the API serves
 * it, and it is not `/`, which only leads to the README.
 *
 * It is tested here because this package already depends on both sides, the user pool that holds the
 * text and the API that answers. In packages/auth the test would need the API, which depends on
 * auth; in packages/api it would need the CDK.
 */

import {
  type ApiContext,
  type HttpResponse,
  NoopObservability,
  route,
} from "@nikovirtala/kiro-remote-api";
import { App, Stack } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { describe, expect, test } from "vitest";
import { KiroRemote } from "./construct.ts";

const HOST = "kiro.example.com";

const stack = new Stack(new App(), "TestStack");
new KiroRemote(stack, "KiroRemote", {
  publicBaseUrl: `https://${HOST}`,
  cognitoDomainPrefix: "kiro-remote-test",
  allowedRepos: ["acme/*"],
});
const template = Template.fromStack(stack);

const [pool] = Object.values(template.findResources("AWS::Cognito::UserPool"));
const invitation: { EmailMessage: string; SMSMessage: string } =
  pool?.Properties.AdminCreateUserConfig.InviteMessageTemplate;

const routeKeys = Object.values(template.findResources("AWS::ApiGatewayV2::Route")).map(
  (r) => r.Properties.RouteKey as string,
);

/** The paths of the addresses on our host, with or without https:// in front. */
function ownPaths(text: string): string[] {
  const found = text.matchAll(new RegExp(`${HOST.replaceAll(".", "\\.")}([^\\s<>"']*)`, "g"));
  return [...new Set([...found].map(([, rest = ""]) => rest.replace(/[.,;:!?)]+$/, "") || "/"))];
}

/** Whether API Gateway passes GET `path` on to a function at all. */
function isRouted(path: string): boolean {
  return routeKeys.some((key) => {
    const [method, pattern = ""] = key.split(" ");
    const prefix = pattern.replace("{proxy+}", "");
    return (
      (method === "GET" || method === "ANY") &&
      (prefix === pattern ? path === pattern : path.startsWith(prefix) && path !== prefix)
    );
  });
}

/** What the API's own router answers to a browser that is not signed in. */
function open(path: string): Promise<HttpResponse> {
  // Only what the router needs to answer without a token.
  const ctx = {
    obs: new NoopObservability(),
    auth: {},
    resourceMetadataUrl: `https://${HOST}/.well-known/oauth-protected-resource/mcp`,
    facade: {
      config: {
        publicBaseUrl: `https://${HOST}`,
        cognitoDomain: "https://cognito.example.com",
        cognitoClientId: "client",
      },
    },
  } as unknown as ApiContext;
  return route(ctx, { method: "GET", path, query: {}, headers: {}, params: {}, host: HOST });
}

/** Why `path` is no use to an invited person, or null when it is one. */
async function deadEnd(path: string): Promise<string | null> {
  if (!isRouted(path)) {
    return "API Gateway has no route for it (404)";
  }
  const { status, headers } = await open(path);
  // 401 is how /mcp makes an assistant start the sign-in.
  if (status >= 400 && status !== 401) {
    return `answers ${status}`;
  }
  const root = (await open("/")).headers.location;
  return root && headers.location === root ? `redirects to ${root}` : null;
}

async function deadEnds(text: string): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  for (const path of ownPaths(text)) {
    const why = await deadEnd(path);
    if (why) {
      found[path] = why;
    }
  }
  return found;
}

describe("the addresses in the invitation", () => {
  test("every one on our own host leads somewhere", async () => {
    expect(ownPaths(invitation.EmailMessage)).not.toEqual([]);
    expect(await deadEnds(invitation.EmailMessage)).toEqual({});
    expect(await deadEnds(invitation.SMSMessage)).toEqual({});
  });

  test("the root and an address nobody serves are found out", async () => {
    const text = `Sign in at https://${HOST}/ or ${HOST}, or at https://${HOST}/v1/nope and https://${HOST}/login.`;
    expect(await deadEnds(text)).toEqual({
      "/": expect.stringContaining("redirects to https://github.com/"),
      "/v1/nope": "answers 404",
      "/login": expect.stringContaining("404"),
    });
  });
});
