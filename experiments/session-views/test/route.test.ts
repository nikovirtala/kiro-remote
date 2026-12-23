import assert from "node:assert/strict";
import { test } from "node:test";
import { makeSecret, route } from "../src/route.ts";

const secret = "abc_DEF-123";

test("only /mcp/<secret> exists: a POST there is MCP", () => {
  assert.equal(route("POST", `/mcp/${secret}`, secret), "mcp");
  assert.equal(route("POST", `/mcp/${secret}?x=1`, secret), "mcp");
});

test("every other path answers not found, whatever the method", () => {
  for (const url of [
    "/",
    "/mcp",
    "/mcp/",
    "/mcp/wrong",
    `/mcp/${secret}/`,
    `/mcp/${secret}x`,
    `/x/${secret}`,
    `//mcp/${secret}`,
    undefined,
  ]) {
    for (const method of ["POST", "GET", "DELETE"]) {
      assert.equal(route(method, url, secret), "not-found", `${method} ${url}`);
    }
  }
});

test("a GET on the path is the readiness check, any other method is refused", () => {
  assert.equal(route("GET", `/mcp/${secret}`, secret), "ready");
  assert.equal(route("DELETE", `/mcp/${secret}`, secret), "method-not-allowed");
});

test("the secret is new at each start", () => {
  assert.notEqual(makeSecret(), makeSecret());
  assert.match(makeSecret(), /^[\w-]{22}$/);
});
