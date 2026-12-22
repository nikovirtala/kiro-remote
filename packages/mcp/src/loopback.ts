/**
 * The production {@link AuthorizationRoundtrip}: start a loopback HTTP server on
 * an ephemeral port, open the authorization URL in the user's browser, and
 * resolve with the authorization `code` once the facade redirects back to
 * http://127.0.0.1:<port>/callback.
 *
 * The browser-open is injected (defaults to the OS opener) so this stays
 * testable, and the authorization URL is NEVER printed or logged.
 */

import { exec } from "node:child_process";
import { createServer } from "node:http";
import { platform } from "node:os";
import type { AuthorizationRoundtrip } from "./oauth.ts";

/** Long enough to look up a Kiro key for the page that ends the sign-in. */
export const LOGIN_TIMEOUT_MS = 15 * 60 * 1000;

/** Opens a URL in the default browser. Injected so tests never spawn one. */
export type UrlOpener = (url: string) => void;

/** Default OS browser opener (never logs the URL). */
export const defaultOpener: UrlOpener = (url: string): void => {
  const cmd = platform() === "darwin" ? "open" : platform() === "win32" ? "start" : "xdg-open";
  // Pass the URL as a single argument; swallow errors (the user may open it
  // manually). The URL is never written to any log.
  exec(`${cmd} "${url.replace(/"/g, "%22")}"`, () => {});
};

export interface LoopbackDeps {
  open?: UrlOpener;
  /** Max milliseconds to wait for the browser callback (default {@link LOGIN_TIMEOUT_MS}). */
  timeoutMs?: number;
}

/** Build the loopback {@link AuthorizationRoundtrip}. */
export function createLoopbackRoundtrip(deps: LoopbackDeps = {}): AuthorizationRoundtrip {
  const open = deps.open ?? defaultOpener;
  const timeoutMs = deps.timeoutMs ?? LOGIN_TIMEOUT_MS;

  return ({ authorizeUrl, state }) =>
    new Promise((resolve, reject) => {
      // The redirect_uri captured at authorize time (with the real ephemeral
      // port) is the SINGLE source of truth: the token exchange MUST send the
      // byte-identical string, because the facade compares it with a strict
      // equality check. We capture it once in the `listen` callback (below) and
      // reuse it here, instead of recomputing from `server.address()` after
      // `server.close()` -- which returns null, yielding a bogus port-0 URI and
      // an "invalid_grant (redirect_uri does not match ...)" failure.
      let boundRedirectUri: string | undefined;

      const server = createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        if (url.pathname !== "/callback") {
          res.statusCode = 404;
          res.end("not found");
          return;
        }
        const code = url.searchParams.get("code");
        const returnedState = url.searchParams.get("state");
        const ok = Boolean(code) && returnedState === state;
        if (!ok) {
          // A request hit /callback WITHOUT the matching code+state. This is a
          // stray/early/duplicate browser request (e.g. Safari issuing a
          // speculative preconnect/probe, a retry, or a /callback without the
          // full query), NOT the genuine facade redirect. Respond politely but
          // DO NOT tear the server down or reject the flow: keep listening so
          // the real callback can still arrive. The `timer` below handles the
          // true "user never completed" case.
          res.statusCode = 400;
          res.setHeader("content-type", "text/plain");
          res.end("kiro-remote login: waiting for the authorization callback.");
          return;
        }
        // Genuine callback: a non-empty code AND a matching state. Only now do
        // we send the success body, stop the server, and resolve.
        res.statusCode = 200;
        res.setHeader("content-type", "text/plain");
        res.end("kiro-remote login complete. You can close this window.");
        server.close();
        clearTimeout(timer);
        if (!boundRedirectUri) {
          // Defensive: the callback fired before the listen callback bound the
          // redirect_uri. This should be impossible (the browser can only be
          // opened after we have the port), but never emit a port-0 URI.
          reject(new Error("loopback callback arrived before the redirect_uri was bound"));
          return;
        }
        // `code` is non-null here because `ok` required Boolean(code).
        resolve({ code: code as string, redirectUri: boundRedirectUri });
      });

      const timer = setTimeout(() => {
        server.close();
        reject(new Error("timed out waiting for the browser authorization callback"));
      }, timeoutMs);

      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        boundRedirectUri = `http://127.0.0.1:${port}/callback`;
        // Open the browser; the URL is never logged.
        open(authorizeUrl(boundRedirectUri));
      });

      server.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
}
