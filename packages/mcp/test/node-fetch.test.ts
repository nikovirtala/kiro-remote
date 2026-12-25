/**
 * The CLI's own adapter of `fetch` (`nodeFetch`, what `kiro-remote mcp` hands to its HttpClient)
 * keeps the answer's headers, so the client takes the API's clock from `Date`: against a local
 * HTTP server whose `Date` is two hours ahead of this machine, two hours behind, and for a machine
 * that is two hours ahead of the server.
 */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HttpClient } from "../src/http-client.ts";
import { nodeFetch } from "../src/node-fetch.ts";
import { principal } from "./helpers.ts";

const HOUR = 3_600_000;
const P = principal();
let server: Server | undefined;

afterEach(async () => {
  vi.useRealTimers();
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  server = undefined;
});

/** A REST API whose answers say the time `offsetMs` away from this machine's real clock. */
async function api(offsetMs: number): Promise<string> {
  const realNow = Date.now;
  const s = createServer((_req, res) => {
    res.setHeader("Date", new Date(realNow() + offsetMs).toUTCString());
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        capabilities: {},
        kiroCliVersion: null,
        activeSessionCount: 0,
        server: { github: { enabled: false, autoCloseOnMerge: "off" } },
      }),
    );
  });
  server = s;
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}

const client = (baseUrl: string) =>
  new HttpClient({ baseUrl, tokens: { accessToken: async () => "tok" }, fetch: nodeFetch });

describe("nodeFetch and the API's clock", () => {
  it.each([
    ["two hours ahead", 2 * HOUR],
    ["two hours behind", -2 * HOUR],
  ])("an API whose Date is %s is the clock the client gives", async (_name, offset) => {
    const c = client(await api(offset));
    await c.capabilities(P);
    expect(Math.abs(c.serverNow() - (Date.now() + offset))).toBeLessThan(2000);
  });

  it("a machine two hours ahead does not keep its own time once the API has answered", async () => {
    const realNow = Date.now();
    const base = await api(0);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(realNow + 2 * HOUR);
    const c = client(base);
    // Before any answer it can only be this machine's clock.
    expect(c.serverNow()).toBeGreaterThanOrEqual(realNow + 2 * HOUR);
    await c.capabilities(P);
    expect(Math.abs(c.serverNow() - realNow)).toBeLessThan(2000);
  });
});
