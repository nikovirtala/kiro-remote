/**
 * The global `fetch`, adapted to the {@link FetchLike} and {@link OAuthFetch} shape the CLI's
 * clients take. The headers go with the answer: `HttpClient.serverNow` reads `Date` from them, so
 * the task stores of `kiro-remote mcp` measure a turn's end on the API's clock.
 */

import type { FetchLike } from "./http-client.ts";
import type { OAuthFetch } from "./oauth.ts";

export const nodeFetch: FetchLike & OAuthFetch = async (url, init) => {
  const res = await fetch(url, {
    method: init.method,
    headers: init.headers,
    ...(init.body !== undefined ? { body: init.body } : {}),
  });
  return { status: res.status, text: () => res.text(), headers: res.headers };
};
