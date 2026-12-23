import { randomBytes, timingSafeEqual } from "node:crypto";

/** The random part of the path, made at each start. */
export function makeSecret(): string {
  return randomBytes(16).toString("base64url");
}

export type Route = "mcp" | "ready" | "not-found" | "method-not-allowed";

/**
 * `/mcp/<secret>` is the only path that exists. A POST there is MCP, a GET is
 * how the starter checks that the tunnel answers, and every other path or
 * method on another path is a 404, with no hint that there is anything here.
 */
export function route(method: string, url: string | undefined, secret: string): Route {
  const path = (url ?? "").split("?")[0] ?? "";
  const expected = `/mcp/${secret}`;
  const a = Buffer.from(path);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return "not-found";
  }
  if (method === "POST") {
    return "mcp";
  }
  return method === "GET" ? "ready" : "method-not-allowed";
}
