/**
 * The HTTP client variant: attaches the bearer token, adds Idempotency-Key on
 * writes, targets /v1, and surfaces non-2xx as HttpClientError.
 */

import { describe, expect, it } from "vitest";
import { HttpClient, HttpClientError } from "../src/http-client.ts";
import { fakeRestFetch, principal, type RecordedRequest } from "./helpers.ts";

const P = principal();

function clientWith(routes: Record<string, { status: number; body: unknown }>) {
  const recorded: RecordedRequest[] = [];
  const client = new HttpClient({
    baseUrl: "https://host",
    tokens: {
      async accessToken() {
        return "tok-123";
      },
    },
    fetch: fakeRestFetch(routes, recorded),
    newIdempotencyKey: () => "idem-1",
  });
  return { client, recorded };
}

describe("HttpClient", () => {
  it("attaches the bearer token and targets /v1 on reads", async () => {
    const { client, recorded } = clientWith({
      "GET /v1/capabilities": {
        status: 200,
        body: {
          capabilities: {},
          kiroCliVersion: "1.2.3",
          activeSessionCount: 0,
          server: { github: { enabled: true, autoCloseOnMerge: "after_turn" } },
        },
      },
    });
    const caps = await client.capabilities(P);
    expect(caps.kiroCliVersion).toBe("1.2.3");
    expect(caps.server).toEqual({ github: { enabled: true, autoCloseOnMerge: "after_turn" } });
    expect(recorded[0].url).toBe("https://host/v1/capabilities");
    expect(recorded[0].headers.authorization).toBe("Bearer tok-123");
    // Reads carry no Idempotency-Key.
    expect(recorded[0].headers["idempotency-key"]).toBeUndefined();
  });

  it("getActivity reads GET /sessions/{id}/activity with after and one turns per turn", async () => {
    const answer = {
      session: { status: "idle", deleting: false },
      rows: [],
      turns: [],
      queue: { items: [], omitted: 0 },
      nextCursor: 7,
      more: false,
      earlier: false,
    };
    const { client, recorded } = clientWith({
      "GET /v1/sessions/s%2F1/activity": { status: 200, body: answer },
      "GET /v1/sessions/gone/activity": { status: 404, body: { title: "Not Found" } },
    });
    expect(await client.getActivity(P, "s/1", { after: 7, turns: ["t1", "t 2"] })).toEqual(answer);
    expect(recorded[0]?.url).toBe(
      "https://host/v1/sessions/s%2F1/activity?after=7&turns=t1&turns=t%202",
    );
    await client.getActivity(P, "s/1", {});
    expect(recorded[1]?.url).toBe("https://host/v1/sessions/s%2F1/activity");
    // Not found is an error here, unlike getTurn: the view says the session cannot be found.
    await expect(client.getActivity(P, "gone", {})).rejects.toMatchObject({ status: 404 });
  });

  it("getTurn reads GET /sessions/{id}/turns/{turnId}, and a 404 is null", async () => {
    const turn = {
      id: "t1",
      sessionId: "s1",
      status: "running",
      stopReason: null,
      startedAt: null,
      endedAt: null,
    };
    const { client, recorded } = clientWith({
      "GET /v1/sessions/s1/turns/t1": { status: 200, body: turn },
      "GET /v1/sessions/s1/turns/gone": { status: 404, body: { title: "Turn Not Found" } },
      "GET /v1/sessions/s1/turns/boom": { status: 500, body: {} },
    });
    expect(await client.getTurn(P, "s1", "t1")).toEqual(turn);
    expect(recorded[0].url).toBe("https://host/v1/sessions/s1/turns/t1");
    expect(await client.getTurn(P, "s1", "gone")).toBeNull();
    await expect(client.getTurn(P, "s1", "boom")).rejects.toBeInstanceOf(HttpClientError);
  });

  it("adds an Idempotency-Key to writes", async () => {
    const { client, recorded } = clientWith({
      "POST /v1/sessions": { status: 202, body: { sessionId: "s1", turnId: null } },
    });
    await client.launchSession(P, { prompt: "x", repos: ["acme/app"] });
    expect(recorded[0].headers["idempotency-key"]).toBe("idem-1");
    expect(recorded[0].method).toBe("POST");
  });

  it("builds query strings for list/events", async () => {
    const { client, recorded } = clientWith({
      "GET /v1/sessions": { status: 200, body: { sessions: [] } },
    });
    await client.listSessions(P, { limit: 5, status: "running" });
    expect(recorded[0].url).toContain("limit=5");
    expect(recorded[0].url).toContain("status=running");
  });

  it("throws HttpClientError on a non-2xx response", async () => {
    const { client } = clientWith({
      "GET /v1/sessions/x": { status: 404, body: { error: "not found" } },
    });
    await expect(client.getSession(P, "x")).rejects.toBeInstanceOf(HttpClientError);
  });
});

describe("HttpClient: waits", () => {
  it("POSTs the wait to /waits with an Idempotency-Key", async () => {
    const wait = { pr: "octo/repo#7", source: "rest" };
    const { client, recorded } = clientWith({
      "POST /v1/sessions/s1/waits": { status: 201, body: wait },
    });
    expect(await client.waitForPullRequest(P, "s1", { pr: "octo/repo#7" })).toEqual(wait);
    expect(recorded[0].headers["idempotency-key"]).toBe("idem-1");
    expect(JSON.parse(recorded[0].body ?? "{}")).toEqual({ pr: "octo/repo#7" });
  });

  it("DELETEs /waits/{owner}/{repo}/{n} for a PR URL", async () => {
    const { client, recorded } = clientWith({
      "DELETE /v1/sessions/s1/waits/octo/repo/7": { status: 204, body: "" },
    });
    await client.stopWaitingForPullRequest(P, "s1", {
      pr: "https://github.com/octo/repo/pull/7",
    });
    expect(recorded[0].method).toBe("DELETE");
    expect(recorded[0].url).toBe("https://host/v1/sessions/s1/waits/octo/repo/7");
  });

  it("refuses something that is not a PR before calling", async () => {
    const { client, recorded } = clientWith({});
    await expect(client.stopWaitingForPullRequest(P, "s1", { pr: "nope" })).rejects.toThrow();
    expect(recorded).toEqual([]);
  });
});

describe("HttpClient: the change feed", () => {
  it("GETs /v1/events with the cursor and limit", async () => {
    const page = { events: [], nextCursor: 7, hasMore: false };
    const { client, recorded } = clientWith({
      "GET /v1/events": { status: 200, body: page },
    });
    expect(await client.listFeedEvents(P, { after: 7, limit: 25 })).toEqual(page);
    expect(recorded[0].url).toBe("https://host/v1/events?after=7&limit=25");
    expect(recorded[0].headers["idempotency-key"]).toBeUndefined();
  });
});

describe("HttpClient: the API's clock", () => {
  /** A client whose every answer carries `Date: <date>`. */
  const dated = (date: () => string) =>
    new HttpClient({
      baseUrl: "https://host",
      tokens: { accessToken: async () => "tok" },
      fetch: async () => ({
        status: 200,
        text: async () => "{}",
        headers: { get: (n: string) => (n.toLowerCase() === "date" ? date() : null) },
      }),
    });

  it("is this machine's clock until an answer says otherwise", () => {
    const before = Date.now();
    const t = dated(() => new Date(0).toUTCString()).serverNow();
    expect(t).toBeGreaterThanOrEqual(before);
  });

  it("follows the Date header of the answers, for a machine whose clock is two hours behind", async () => {
    const twoHours = 2 * 3_600_000;
    const client = dated(() => new Date(Date.now() + twoHours).toUTCString());
    await client.capabilities(P);
    const t = client.serverNow();
    expect(Math.abs(t - (Date.now() + twoHours))).toBeLessThan(2000);
  });

  it("never goes back, when a later answer says an earlier time", async () => {
    let ahead = 60_000;
    const client = dated(() => new Date(Date.now() + ahead).toUTCString());
    await client.capabilities(P);
    const first = client.serverNow();
    ahead = 0;
    await client.capabilities(P);
    expect(client.serverNow()).toBeGreaterThanOrEqual(first);
  });
});

describe("the task stores of the stdio CLI", () => {
  it("read the API's clock through the client, and the in-process client has none", async () => {
    const { storeClock } = await import("../src/extensions.ts");
    const http = new HttpClient({
      baseUrl: "https://host",
      tokens: { accessToken: async () => "tok" },
      fetch: async () => ({
        status: 200,
        text: async () => "{}",
        headers: { get: () => new Date(Date.now() + 3_600_000).toUTCString() },
      }),
    });
    await http.capabilities(P);
    const now = storeClock(http).now;
    expect(now).toBeDefined();
    expect((now as () => number)() - Date.now()).toBeGreaterThan(3_500_000);
    expect(storeClock({} as never)).toEqual({});
  });
});
