/**
 * Connecting an assistant, from its request to its tokens (docs/design/kiro-accounts.md, KA-18 to
 * KA-31). A fake browser goes through the real handlers; only Cognito and AWS are faked.
 */

import {
  CreateSecretCommand,
  DescribeSecretCommand,
  PutSecretValueCommand,
  RestoreSecretCommand,
  type SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import { Repository, type RepositoryDeps } from "@nikovirtala/kiro-remote-core";
import { beforeEach, describe, expect, test } from "vitest";
import { handleAuthorize } from "./authorize.ts";
import { handleCallback } from "./callback.ts";
import { CimdFetcher } from "./cimd.ts";
import { ClientResolver } from "./clients.ts";
import type { FacadeConfig } from "./config.ts";
import { handleConnect, handleSignedOut } from "./connect.ts";
import { SecretsManagerKiroKeyStore } from "./kiro-key-store.ts";
import { generateCodeVerifier, s256Challenge } from "./pkce.ts";
import { newBrowserBinding } from "./sign-in.ts";
import {
  FakeBrowser,
  FakeCognito,
  FakeDdbClient,
  FakeKiroKeyStore,
  FakeKms,
  FakeS3Client,
  idTokenFor,
} from "./test-helpers.ts";
import { handleToken } from "./token.ts";
import type { FacadeResponse } from "./types.ts";

const config: FacadeConfig = {
  publicBaseUrl: "https://kiro.example.com",
  mcpResource: "https://kiro.example.com/mcp",
  scopesSupported: ["sessions:read"],
  cognitoDomain: "https://pool.auth.eu-north-1.amazoncognito.com",
  cognitoClientId: "facadeclient123",
  cognitoJwksUri: "https://cognito-idp/jwks.json",
  cimdAllowedHosts: ["claude.ai"],
  kmsKeyId: "kms-key",
};
const CLIENT = "claude";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const WORK = { userId: "work-sub", email: "work@example.com" };
const HOME = { userId: "home-sub", email: "me@example.com" };
const KEY = "ksk_abcdefgh12345678";
const T0 = 1_700_000_000_000;

/** A deployment, and the login that each browser is signed in to at Cognito. */
class Deployment {
  now = T0;
  readonly keys = new FakeKiroKeyStore();
  readonly kms = new FakeKms();
  readonly signedIn = new Map<FakeBrowser, { userId: string; email?: string }>();
  readonly repo = new Repository({
    ddb: new FakeDdbClient(),
    s3: new FakeS3Client(),
    tableName: "t",
    bucketName: "b",
    now: () => this.now,
  } as unknown as RepositoryDeps);
  /** Every token set Cognito gave out, by its access token. */
  readonly issued: string[] = [];

  /** An assistant asks to be connected. Returns where Cognito is asked. */
  async authorize(browser: FakeBrowser, over: Record<string, string> = {}, name = "Claude") {
    const verifier = generateCodeVerifier();
    const query = new URLSearchParams({
      response_type: "code",
      client_id: CLIENT,
      redirect_uri: REDIRECT,
      code_challenge: s256Challenge(verifier),
      code_challenge_method: "S256",
      state: "client-state",
      ...over,
    });
    const res = browser.receive(
      await handleAuthorize(browser.request(`/oauth/authorize?${query}`), {
        config,
        repo: this.repo,
        clients: new ClientResolver({
          cimd: new CimdFetcher({ allowedHosts: [] }),
          preRegistered: [
            {
              clientId: CLIENT,
              clientName: name,
              redirectUris: [REDIRECT, "http://127.0.0.1/callback"],
            },
          ],
        }),
      }),
    );
    expect(res.status).toBe(302);
    // Without it Cognito does not tell the address that the page has to show.
    const scope = new URL(res.headers.location as string).searchParams.get("scope");
    expect(scope?.split(" ")).toEqual(expect.arrayContaining(["openid", "email"]));
    return { cognito: res.headers.location as string, verifier };
  }

  /** Cognito signs the browser in without a question and sends it back. */
  async callback(browser: FakeBrowser, cognitoUrl: string): Promise<FacadeResponse> {
    const state = new URL(cognitoUrl).searchParams.get("state") as string;
    const login = this.signedIn.get(browser);
    const access = `access-${this.issued.length + 1}-${login?.userId}`;
    this.issued.push(access);
    const cognito = new FakeCognito({
      codeTokenSet: {
        access_token: access,
        token_type: "Bearer",
        expires_in: 900,
        ...(login ? { id_token: idTokenFor(login, config.cognitoClientId) } : {}),
      },
    });
    return browser.receive(
      await handleCallback(
        browser.request(`/oauth/callback?code=cognito-code&state=${encodeURIComponent(state)}`),
        { config, repo: this.repo, cognito, kms: this.kms },
      ),
    );
  }

  open(browser: FakeBrowser, url: string) {
    return this.connect(browser.request(url));
  }

  submit(browser: FakeBrowser, page: string, key = "") {
    const id = new URL(page).searchParams.get("id") as string;
    return this.connect(browser.request("/oauth/connect", { id, key }));
  }

  connect(req: Parameters<typeof handleConnect>[0]) {
    return handleConnect(req, { config, repo: this.repo, kiroKeys: this.keys });
  }

  /** From the assistant's request to the connect page. */
  async toPage(browser: FakeBrowser, over?: Record<string, string>, name?: string) {
    const { cognito, verifier } = await this.authorize(browser, over, name);
    const res = await this.callback(browser, cognito);
    expect(res.status).toBe(302);
    const page = res.headers.location as string;
    expect(new URL(page).pathname).toBe("/oauth/connect");
    return { page, verifier };
  }

  /** What the assistant gets for the code in `res`. */
  async tokens(res: FacadeResponse, verifier: string) {
    const to = new URL(res.headers.location as string);
    expect(to.origin + to.pathname).toBe(REDIRECT);
    const answer = await handleToken(
      {
        method: "POST",
        path: "/oauth/token",
        query: {},
        headers: {},
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: to.searchParams.get("code") ?? "",
          code_verifier: verifier,
          client_id: CLIENT,
          redirect_uri: REDIRECT,
        }).toString(),
      },
      { repo: this.repo, cognito: new FakeCognito(), kms: this.kms },
    );
    expect(answer.status).toBe(200);
    return JSON.parse(answer.body) as { access_token: string };
  }
}

let d: Deployment;
let browser: FakeBrowser;
beforeEach(() => {
  d = new Deployment();
  browser = new FakeBrowser();
  d.signedIn.set(browser, WORK);
});

describe("connecting an assistant", () => {
  test("a login without a key enters it on the page, and the assistant gets fresh tokens", async () => {
    const { page, verifier } = await d.toPage(browser);
    const shown = await d.open(browser, page);
    expect(shown.status).toBe(200);
    expect(shown.body).toContain("<h1>Connect <bdi>Claude</bdi></h1>");
    expect(shown.body).toContain("<p>Sends you on to <strong>claude.ai</strong></p>");
    expect(shown.body).toContain("work@example.com");
    expect(shown.body).toContain("Kiro key: none yet");

    const connected = await d.submit(browser, page, ` ${KEY}\n`);
    expect(connected.status).toBe(303);
    expect(d.keys.keys).toEqual(new Map([[WORK.userId, KEY]]));

    const done = await d.callback(browser, connected.headers.location as string);
    expect(new URL(done.headers.location as string).searchParams.get("state")).toBe("client-state");
    // The first round's tokens were thrown away.
    expect((await d.tokens(done, verifier)).access_token).toBe("access-2-work-sub");
    expect(browser.cookies.size).toBe(0);
  });

  test("a login with a key connects without entering one, and can replace it", async () => {
    d.keys.keys.set(WORK.userId, "ksk_old_old_old");
    const first = await d.toPage(browser);
    const shown = await d.open(browser, first.page);
    expect(shown.body).toContain("Kiro key: stored on 2026-12-01");
    expect(shown.body).not.toContain("required");
    expect((await d.submit(browser, first.page)).status).toBe(303);
    expect(d.keys.keys.get(WORK.userId)).toBe("ksk_old_old_old");

    const second = await d.toPage(browser);
    expect((await d.submit(browser, second.page, KEY)).status).toBe(303);
    expect(d.keys.keys.get(WORK.userId)).toBe(KEY);
  });

  test("a login without a key is not connected", async () => {
    const { page } = await d.toPage(browser);
    const refused = await d.submit(browser, page);
    expect(refused.status).toBe(400);
    expect(refused.headers.location).toBeUndefined();
    expect(refused.body).toContain("Enter one to connect");
    // The page is still there.
    expect((await d.submit(browser, page, KEY)).status).toBe(303);
  });

  test("the first sign-in alone gives the assistant nothing", async () => {
    const { cognito } = await d.authorize(browser);
    const res = await d.callback(browser, cognito);
    expect(new URL(res.headers.location as string).origin).toBe("https://kiro.example.com");
  });

  test("a login whose address Cognito does not tell is not connected", async () => {
    d.signedIn.set(browser, { userId: WORK.userId });
    const { cognito } = await d.authorize(browser);
    const res = await d.callback(browser, cognito);
    expect(new URL(res.headers.location as string).searchParams.get("error")).toBe("server_error");
  });
});

describe("only the login on the page", () => {
  test("another login in the second round sees the page again, as itself", async () => {
    const { page, verifier } = await d.toPage(browser);
    const connected = await d.submit(browser, page, KEY);
    d.signedIn.set(browser, HOME);
    const res = await d.callback(browser, connected.headers.location as string);
    const again = res.headers.location as string;
    expect(new URL(again).pathname).toBe("/oauth/connect");
    expect((await d.open(browser, again)).body).toContain("me@example.com");

    // The key goes to the login that is on the page now, and so do the tokens.
    const other = await d.submit(browser, again, "ksk_home_home_home");
    expect(d.keys.keys.get(HOME.userId)).toBe("ksk_home_home_home");
    expect(d.keys.keys.get(WORK.userId)).toBe(KEY);
    const done = await d.callback(browser, other.headers.location as string);
    expect((await d.tokens(done, verifier)).access_token).toMatch(/home-sub$/);
  });

  test("a login named in the request is ignored", async () => {
    const { page } = await d.toPage(browser);
    const id = new URL(page).searchParams.get("id") as string;
    const form = { id, key: KEY, userId: HOME.userId, sub: HOME.userId, email: HOME.email };
    await d.connect(browser.request("/oauth/connect", form));
    expect([...d.keys.keys.keys()]).toEqual([WORK.userId]);
  });

  test("Not you? ends the browser's session at Cognito", async () => {
    const { page } = await d.toPage(browser);
    const { body } = await d.open(browser, page);
    const href = /<a href="([^"]+)">Not you\? Sign out/.exec(body)?.[1]?.replaceAll("&#38;", "&");
    const url = new URL(href as string);
    expect(url.origin + url.pathname).toBe(`${config.cognitoDomain}/logout`);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: "facadeclient123",
      logout_uri: "https://kiro.example.com/oauth/signed-out",
    });
    expect(handleSignedOut().body).toContain("Connect the assistant again");
    expect(d.keys.keys.size).toBe(0);
  });
});

describe("only the browser that started the sign-in", () => {
  test("a callback in another browser is refused and does not disturb the first", async () => {
    const stranger = new FakeBrowser();
    d.signedIn.set(stranger, HOME);
    const { cognito } = await d.authorize(stranger);
    const refused = await d.callback(browser, cognito);
    expect(refused.status).toBe(400);
    expect(refused.body).not.toContain("<form");
    expect((await d.callback(stranger, cognito)).status).toBe(302);
  });

  test("the cookie counts by its value, not by its name", async () => {
    const { page } = await d.toPage(browser);
    const forged = new FakeBrowser();
    for (const name of browser.cookies.keys()) {
      forged.cookies.set(name, "guessed");
    }
    expect((await d.submit(forged, page, KEY)).status).toBe(400);
    expect(d.keys.keys.size).toBe(0);
  });

  test("a page opened or submitted in another browser stores nothing", async () => {
    const stranger = new FakeBrowser();
    d.signedIn.set(stranger, HOME);
    const { page } = await d.toPage(stranger);
    // The owner has a sign-in of their own under way, so a cookie is there, but another one.
    await d.authorize(browser);
    for (const res of [await d.open(browser, page), await d.submit(browser, page, KEY)]) {
      expect(res.status).toBe(400);
      expect(res.body).not.toContain("<form");
    }
    expect(d.keys.keys.size).toBe(0);
  });

  test("the second round is refused in another browser too", async () => {
    const { page } = await d.toPage(browser);
    const connected = await d.submit(browser, page, KEY);
    const stranger = new FakeBrowser();
    d.signedIn.set(stranger, WORK);
    expect((await d.callback(stranger, connected.headers.location as string)).status).toBe(400);
  });

  test("a Connect that another site sends is refused", async () => {
    const { page } = await d.toPage(browser);
    const id = new URL(page).searchParams.get("id") as string;
    const req = browser.request("/oauth/connect", { id, key: KEY });
    for (const origin of ["https://evil.example", "null"]) {
      req.headers.origin = origin;
      expect((await d.connect(req)).status).toBe(400);
    }
    req.headers.origin = "https://kiro.example.com";
    expect((await d.connect(req)).status).toBe(303);
  });

  test("two sign-ins at once in one browser do not affect each other", async () => {
    const one = await d.toPage(browser);
    d.signedIn.set(browser, HOME);
    const two = await d.toPage(browser);
    expect((await d.open(browser, one.page)).body).toContain("work@example.com");
    expect((await d.open(browser, two.page)).body).toContain("me@example.com");

    const second = await d.submit(browser, two.page, "ksk_home_home_home");
    const homeDone = await d.callback(browser, second.headers.location as string);
    expect((await d.tokens(homeDone, two.verifier)).access_token).toMatch(/home-sub$/);

    d.signedIn.set(browser, WORK);
    const first = await d.submit(browser, one.page, KEY);
    const workDone = await d.callback(browser, first.headers.location as string);
    expect((await d.tokens(workDone, one.verifier)).access_token).toMatch(/work-sub$/);
    expect(Object.fromEntries(d.keys.keys)).toEqual({
      [WORK.userId]: KEY,
      [HOME.userId]: "ksk_home_home_home",
    });
  });

  test("the cookie is out of reach of scripts, other sites and plain http", async () => {
    const { setCookie } = newBrowserBinding();
    expect(setCookie).toMatch(/^__Host-[^=]+=[^;]{40,}; Max-Age=1800; /);
    expect(setCookie).toMatch(/Path=\/; Secure; HttpOnly; SameSite=Lax$/);
  });
});

describe("how long the page lasts", () => {
  test("it expires after 10 minutes, and a reload does not extend it", async () => {
    const { page } = await d.toPage(browser);
    d.now = T0 + 9 * 60_000;
    expect((await d.open(browser, page)).status).toBe(200);
    d.now = T0 + 10 * 60_000 + 1_000;
    expect((await d.open(browser, page)).status).toBe(400);
    expect((await d.submit(browser, page, KEY)).status).toBe(400);
    expect(d.keys.keys.size).toBe(0);
  });

  test("a successful Connect does not work a second time", async () => {
    const { page } = await d.toPage(browser);
    expect((await d.submit(browser, page, KEY)).status).toBe(303);
    expect((await d.submit(browser, page, "ksk_second_second")).status).toBe(400);
    expect(d.keys.keys.get(WORK.userId)).toBe(KEY);
  });

  test("a reload, a malformed key and a failed store leave it usable", async () => {
    const { page } = await d.toPage(browser);
    await d.open(browser, page);
    for (const bad of [
      "sk-ant-something-else",
      "ksk_short",
      "ksk_with space inside",
      "x".repeat(5000),
    ]) {
      const res = await d.submit(browser, page, bad);
      expect(res.status).toBe(400);
      expect(res.body).toContain("<form");
      expect(res.body).not.toContain(bad);
    }
    d.keys.fail = "store";
    const failed = await d.submit(browser, page, KEY);
    expect(failed.status).toBe(503);
    expect(failed.body).toContain("could not be stored");
    d.keys.fail = "store-restored";
    expect((await d.submit(browser, page, KEY)).body).toContain("is active again");
    d.keys.fail = "status";
    expect((await d.open(browser, page)).status).toBe(503);
    d.keys.fail = null;
    expect((await d.submit(browser, page, KEY)).status).toBe(303);
  });
});

describe("what the page gives away", () => {
  test("no script, no frame, no cache, and never the key", async () => {
    const { page } = await d.toPage(browser);
    d.keys.fail = "store";
    const responses = [await d.open(browser, page), await d.submit(browser, page, KEY)];
    d.keys.fail = null;
    for (const res of responses) {
      expect(res.headers["cache-control"]).toBe("no-store");
      // With no-referrer, a browser's form would say `Origin: null` and be refused.
      expect(res.headers["referrer-policy"]).toBe("same-origin");
      const csp = res.headers["content-security-policy"];
      expect(csp).toContain("default-src 'none'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).not.toContain("script-src");
      expect(res.body).not.toContain("<script");
    }
    responses.push(await d.submit(browser, page, KEY));
    responses.push(await d.callback(browser, responses.at(-1)?.headers.location as string));
    // Bodies, addresses and what is logged about them.
    expect(JSON.stringify(responses)).not.toContain(KEY);
  });

  test("the application's name cannot put markup or a false host on it", async () => {
    const name = `<img src=x onerror=alert(1)>${"A".repeat(500)}`;
    const { page } = await d.toPage(browser, {}, name);
    const { body } = await d.open(browser, page);
    expect(body).not.toContain("<img");
    expect(body).toContain("<p>Sends you on to <strong>claude.ai</strong></p>");
    expect(body).not.toContain("A".repeat(100));
  });

  test.each([
    ["turns the writing direction", "Claude\u202e", "Claude"],
    ["isolates and marks", "\u2066Claude\u2069\u200f", "Claude"],
    ["breaks the line", "Claude\u2028\nwants\tin", "Claude wants in"],
    ["shows nothing at all", "\u200b\u202e", "an application without a name"],
    ["pads with letters that are blank", `Claude${"\u3164\u2800".repeat(40)}x`, "Claude x"],
    ["names another host", "Claude (chatgpt.com)", "Claude (chatgpt.com)"],
  ])("a name that %s does not touch the host", async (_what, name, shown) => {
    const { page } = await d.toPage(browser, {}, name);
    const { body } = await d.open(browser, page);
    expect(body).toContain(`<h1>Connect <bdi>${shown}</bdi></h1>`);
    expect(body).toContain("<p>Sends you on to <strong>claude.ai</strong></p>");
    // Nothing invisible is left anywhere on the page, its title included.
    expect(body.replaceAll("\n", "")).not.toMatch(/[\p{C}\p{Zl}\p{Zp}]/u);
  });

  test("the CLI is shown as this computer", async () => {
    const { page } = await d.toPage(browser, { redirect_uri: "http://127.0.0.1:54321/callback" });
    expect((await d.open(browser, page)).body).toContain(
      "<strong>127.0.0.1</strong> (this computer)",
    );
  });
});

describe("SecretsManagerKiroKeyStore", () => {
  const NAME = "kiro-remote/kiro-api-key/work-sub";

  /** Secrets Manager with one secret, as the service behaves around deletion. */
  function service(initial: { value: string; deleted?: boolean } | null) {
    const state = { secret: initial, calls: [] as string[], failPut: false };
    const fail = (name: string) => Object.assign(new Error("no"), { name });
    const client = {
      // biome-ignore lint/suspicious/noExplicitAny: a fake client over four commands.
      async send(command: any) {
        state.calls.push(command.constructor.name);
        expect(command.input.SecretId ?? command.input.Name).toBe(NAME);
        if (command instanceof DescribeSecretCommand) {
          if (!state.secret) throw fail("ResourceNotFoundException");
          return {
            LastChangedDate: new Date(0),
            ...(state.secret.deleted ? { DeletedDate: new Date(0) } : {}),
          };
        }
        if (command instanceof CreateSecretCommand) {
          if (state.secret) throw fail("ResourceExistsException");
          state.secret = { value: command.input.SecretString as string };
        } else if (command instanceof RestoreSecretCommand && state.secret) {
          state.secret.deleted = false;
        } else if (command instanceof PutSecretValueCommand && state.secret) {
          if (state.failPut) throw fail("InternalServiceError");
          if (state.secret.deleted) throw fail("InvalidRequestException");
          state.secret.value = command.input.SecretString as string;
        } else {
          throw fail("Unexpected");
        }
        return {};
      },
    } as unknown as SecretsManagerClient;
    return { state, store: new SecretsManagerKiroKeyStore(client) };
  }

  test("creates the first key, and replaces it later", async () => {
    const { state, store } = service(null);
    expect(await store.status("work-sub")).toEqual({ stored: false });
    await store.store("work-sub", KEY);
    expect(await store.status("work-sub")).toEqual({ stored: true, since: new Date(0) });
    await store.store("work-sub", "ksk_replaced");
    expect(state.secret).toEqual({ value: "ksk_replaced" });
  });

  test("a deleted secret counts as no key, and is restored before it is replaced", async () => {
    const { state, store } = service({ value: "ksk_old", deleted: true });
    expect(await store.status("work-sub")).toEqual({ stored: false });
    await store.store("work-sub", KEY);
    expect(state.secret).toEqual({ value: KEY, deleted: false });
  });

  test("says when a failure left the old key active, without quoting the new one", async () => {
    const { state, store } = service({ value: "ksk_old", deleted: true });
    state.failPut = true;
    const err = await store.store("work-sub", KEY).catch((e: unknown) => e);
    expect(err).toMatchObject({ name: "KiroKeyStoreError", oldKeyRestored: true });
    expect(String(err)).not.toContain(KEY);
  });

  test("a user id cannot address another secret", async () => {
    const { store } = service(null);
    await expect(store.status("../other/secret")).rejects.toThrow("not a user id");
  });
});
