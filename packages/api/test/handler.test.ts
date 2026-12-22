import { CimdFetcher, ClientResolver } from "@nikovirtala/kiro-remote-auth";
import { describe, expect, test } from "vitest";
import { createHandler } from "../src/router.ts";
import { authHeader, buildHarness, makeEvent, mintToken } from "./helpers.ts";

describe("Lambda handler over API Gateway HTTP API v2 events", () => {
  test("parses the event, authenticates, and returns the proxy result shape", async () => {
    const h = buildHarness();
    h.seedSession({ id: "s1" });
    const handler = createHandler(h.ctx);
    const result = await handler(
      makeEvent({
        method: "GET",
        path: "/v1/sessions/s1",
        headers: authHeader(mintToken({})),
      }),
    );
    expect(result.statusCode).toBe(200);
    expect(result.headers?.["content-type"]).toBe("application/json");
    expect(JSON.parse(result.body as string).id).toBe("s1");
  });

  test("base64-encoded POST body is decoded before validation", async () => {
    const h = buildHarness({ ids: ["s-new", "cmd", "turn"] });
    const handler = createHandler(h.ctx);
    const body = Buffer.from(JSON.stringify({ prompt: "hi", repos: ["acme/app"] })).toString(
      "base64",
    );
    const event = makeEvent({
      method: "POST",
      path: "/v1/sessions",
      headers: { ...authHeader(mintToken({})), "idempotency-key": "k" },
      body,
    });
    const result = await handler({ ...event, isBase64Encoded: true });
    expect(result.statusCode).toBe(202);
    expect(h.queue.commands[0].kind).toBe("launch");
  });

  test("cookies are read from and written to where payload format 2.0 has them", async () => {
    const h = buildHarness();
    h.ctx.facade.authorize = {
      config: h.ctx.facade.config,
      repo: h.repo,
      clients: new ClientResolver({
        cimd: new CimdFetcher({ allowedHosts: [] }),
        preRegistered: [{ clientId: "c", clientName: "C", redirectUris: ["https://c.example/cb"] }],
      }),
      generateState: () => "up-state",
    };
    // biome-ignore lint/suspicious/noExplicitAny: the callback below ends before it asks Cognito.
    h.ctx.facade.callback = { config: h.ctx.facade.config, repo: h.repo } as any;
    const handler = createHandler(h.ctx);
    const query = {
      response_type: "code",
      client_id: "c",
      redirect_uri: "https://c.example/cb",
      code_challenge: "x",
      code_challenge_method: "S256",
    };
    const started = await handler(makeEvent({ method: "GET", path: "/oauth/authorize", query }));
    expect(started.statusCode).toBe(302);
    expect(started.headers).not.toHaveProperty("set-cookie");
    expect(started.cookies).toHaveLength(1);

    const back = makeEvent({
      method: "GET",
      path: "/oauth/callback",
      query: { state: "up-state", error: "access_denied" },
    });
    expect((await handler(back)).statusCode).toBe(400);
    const cookies = ["other=1", String(started.cookies?.[0]).split(";")[0] as string];
    const ended = await handler({ ...back, cookies });
    expect(ended.statusCode).toBe(302);
    expect(ended.headers?.location).toContain("https://c.example/cb?error=access_denied");
  });

  test("the connect page and the page after signing out are served without a token", async () => {
    const h = buildHarness();
    const { config } = h.ctx.facade;
    // biome-ignore lint/suspicious/noExplicitAny: without a page the key store is not asked.
    h.ctx.facade.connect = { config, repo: h.repo, kiroKeys: {} as any };
    const handler = createHandler(h.ctx);
    const get = (path: string) => handler(makeEvent({ method: "GET", path }));
    const refused = await get("/oauth/connect");
    expect(refused.statusCode).toBe(400);
    expect(refused.body).toContain("Nothing to connect here");
    const out = await get("/oauth/signed-out");
    expect(out.statusCode).toBe(200);
    expect(out.body).toContain("Connect the assistant again");
  });

  test("GET / redirects unauthenticated to the README", async () => {
    const h = buildHarness();
    const handler = createHandler(h.ctx);
    const result = await handler(makeEvent({ method: "GET", path: "/" }));
    expect(result.statusCode).toBe(301);
    expect(result.headers?.location).toBe("https://github.com/nikovirtala/kiro-remote#readme");
  });

  test("POST / is not redirected", async () => {
    const h = buildHarness();
    const handler = createHandler(h.ctx);
    const result = await handler(makeEvent({ method: "POST", path: "/" }));
    expect(result.statusCode).toBe(404);
  });

  test("GET /passkeys/add redirects unauthenticated to the Cognito passkey page", async () => {
    const h = buildHarness();
    const handler = createHandler(h.ctx);
    const result = await handler(makeEvent({ method: "GET", path: "/passkeys/add" }));
    expect(result.statusCode).toBe(302);
    expect(result.headers?.location).toBe(
      "https://cognito.example.com/passkeys/add?client_id=cognito-app-client&redirect_uri=https%3A%2F%2Fkiro.example.com%2Fpasskeys%2Fadded",
    );
  });

  test("GET /passkeys/added renders a static success page unauthenticated", async () => {
    const h = buildHarness();
    const handler = createHandler(h.ctx);
    const result = await handler(
      makeEvent({ method: "GET", path: "/passkeys/added", query: { code: "x" } }),
    );
    expect(result.statusCode).toBe(200);
    expect(result.headers?.["content-type"]).toContain("text/html");
    expect(result.body).toContain("Passkey added");
  });

  test("GET /passkeys/added shows an escaped Cognito error", async () => {
    const h = buildHarness();
    const handler = createHandler(h.ctx);
    const result = await handler(
      makeEvent({
        method: "GET",
        path: "/passkeys/added",
        query: { error: "access_denied", error_description: "<script>x</script>" },
      }),
    );
    expect(result.statusCode).toBe(400);
    expect(result.body).toContain("access_denied");
    expect(result.body).not.toContain("<script>");
  });

  test("unknown path returns 404 problem+json", async () => {
    const h = buildHarness();
    const handler = createHandler(h.ctx);
    const result = await handler(
      makeEvent({ method: "GET", path: "/v1/nope", headers: authHeader(mintToken({})) }),
    );
    expect(result.statusCode).toBe(404);
    expect(result.headers?.["content-type"]).toBe("application/problem+json");
  });
});
