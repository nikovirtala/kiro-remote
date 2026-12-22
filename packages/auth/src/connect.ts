/**
 * The connect page: between the sign-in and the assistant, for every connection.
 *
 *   GET  /oauth/connect?id=<page>   show it
 *   POST /oauth/connect             Connect, with a Kiro API key if one was entered
 *   GET  /oauth/signed-out          where "Not you?" ends, after Cognito's /logout
 *
 * It shows which application is about to be connected as which login, asks for the login's Kiro key
 * when there is none, and replaces it when there is. A login without a key is not connected. The
 * page lives on the server for 10 minutes, belongs to the browser that started the sign-in, and is
 * used up by a successful Connect. Everything short of that leaves it as it was.
 *
 * The key is stored for the login on the page, never for one the request names. It is never logged
 * and never put into a page or an address again. See docs/design/kiro-accounts.md.
 */

import { createHash } from "node:crypto";
import { looksLikeKiroKey, type Repository } from "@nikovirtala/kiro-remote-core";
import type { FacadeConfig } from "./config.ts";
import { type KiroKeyStatus, type KiroKeyStore, KiroKeyStoreError } from "./kiro-key-store.ts";
import { generateOpaqueToken } from "./pkce.ts";
import {
  appendQuery,
  type Login,
  publicBase,
  type SignIn,
  type SignInSecrets,
  sameBrowser,
  startRound,
} from "./sign-in.ts";
import {
  errorPageResponse,
  escapeHtml,
  type FacadeRequest,
  type FacadeResponse,
  parseForm,
  redirectResponse,
} from "./types.ts";

export const CONNECT_PATH = "/oauth/connect";
export const SIGNED_OUT_PATH = "/oauth/signed-out";

export interface ConnectDeps extends SignInSecrets {
  config: FacadeConfig;
  repo: Repository;
  kiroKeys: KiroKeyStore;
}

/** What the page needs, kept in an OAUTH#TX item under {@link pageKey}. */
interface ConnectPage {
  signIn: SignIn;
  login: Login;
}

const pageKey = (id: string): string => `connect:${id}`;

/** Keep a page for this login and send the browser to it. Its own address survives a reload. */
export async function openConnectPage(
  deps: { config: FacadeConfig; repo: Repository },
  signIn: SignIn,
  login: Login,
): Promise<FacadeResponse> {
  const id = generateOpaqueToken();
  const page: ConnectPage = { signIn, login };
  await deps.repo.putOAuthTx(pageKey(id), { ...page });
  return redirectResponse(appendQuery(`${publicBase(deps.config)}${CONNECT_PATH}`, { id }));
}

/** The page `id`, for the browser it belongs to. */
async function pageFor(
  req: FacadeRequest,
  deps: ConnectDeps,
  id: string | undefined,
): Promise<ConnectPage | null> {
  const tx = id ? await deps.repo.getOAuthTx(pageKey(id)) : null;
  const page = tx?.data as unknown as ConnectPage | undefined;
  return page && sameBrowser(req, page.signIn) ? page : null;
}

const gone = (): FacadeResponse =>
  withBranch(
    errorPageResponse(
      400,
      "Nothing to connect here",
      "This page has expired, was used already, or was opened in another browser. Connect the assistant again. If you entered a key, it may have been stored already.",
    ),
    "page_not_found",
  );

export async function handleConnect(
  req: FacadeRequest,
  deps: ConnectDeps,
): Promise<FacadeResponse> {
  const form = req.method === "POST" ? parseForm(req.body) : null;
  const id = form ? form.id : req.query.id;
  // The cookie does not come with a request from another site (SameSite), and the id is not known
  // there. This says the same once more, where the browser tells.
  const origin = req.headers.origin;
  if (form && origin && origin !== new URL(deps.config.publicBaseUrl).origin) {
    return gone();
  }
  const page = await pageFor(req, deps, id);
  if (!id || !page) {
    return gone();
  }
  const { userId } = page.login;

  let status: KiroKeyStatus;
  try {
    status = await deps.kiroKeys.status(userId);
  } catch {
    return withBranch(
      errorPageResponse(
        503,
        "Try again in a moment",
        "Whether this login has a Kiro key could not be looked up. Nothing was changed. Reload this page.",
      ),
      "key_status_failed",
    );
  }
  const show = (httpStatus: number, branch: string, problem?: string): FacadeResponse =>
    withBranch(connectPage(httpStatus, { id, page, status, config: deps.config, problem }), branch);

  if (!form) {
    return show(200, "shown");
  }
  const key = (form.key ?? "").trim();
  if (!key && !status.stored) {
    return show(400, "key_missing", "This login has no Kiro key yet. Enter one to connect.");
  }
  if (key && !looksLikeKiroKey(key)) {
    return show(
      400,
      "key_malformed",
      "That does not look like a Kiro API key: they start with ksk_. Nothing was stored.",
    );
  }
  if (key) {
    try {
      await deps.kiroKeys.store(userId, key);
    } catch (err) {
      const restored = err instanceof KiroKeyStoreError && err.oldKeyRestored;
      if (restored) {
        status = { stored: true, since: null };
      }
      return show(
        503,
        "key_store_failed",
        restored
          ? "The key could not be stored, and the key this login had before is active again. Enter the new one once more."
          : "The key could not be stored. Try again.",
      );
    }
  }
  // Used up only now, so that everything above leaves the page usable. Of two at once, one goes on.
  if (!(await deps.repo.consumeOAuthTx(pageKey(id)))) {
    return gone();
  }
  const res = redirectResponse(await startRound(deps, page.signIn, userId));
  // 303: the browser follows with a GET and does not send the key along.
  return withBranch({ ...res, status: 303 }, key ? "key_stored" : "connected");
}

/** GET /oauth/signed-out: static. Nothing is carried over from the sign-in that was left. */
export function handleSignedOut(): FacadeResponse {
  return html(200, "Signed out", "<h1>Signed out</h1><p>Connect the assistant again.</p>");
}

/* ----------------------------------- page ---------------------------------- */

const STYLE = `:root{color-scheme:light dark}
body{font:1rem/1.5 system-ui,sans-serif;max-width:26rem;margin:12vh auto;padding:0 1.25rem}
h1{font-size:1.5rem;line-height:1.25;margin:0;overflow-wrap:anywhere}
p{margin:.25rem 0 1.5rem;overflow-wrap:anywhere}
label{display:block;font-weight:600}
input{font:inherit;width:100%;box-sizing:border-box;padding:.5rem;margin:.25rem 0 1.5rem}
button{font:inherit;padding:.5rem 1.25rem;margin-right:1rem}
[role=alert]{border-left:.25rem solid #c22;padding-left:.75rem}`;

const HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  // No script and no frame. There is no form-action: browsers apply it to the redirects after the
  // form too, and those end at the application's own address.
  "content-security-policy": `default-src 'none'; style-src 'sha256-${createHash("sha256").update(STYLE).digest("base64")}'; base-uri 'none'; frame-ancestors 'none'`,
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  // Not no-referrer: with it, a browser sends `Origin: null` with the form, and the check in
  // handleConnect refuses that.
  "referrer-policy": "same-origin",
};

function html(status: number, title: string, body: string): FacadeResponse {
  return {
    status,
    headers: { ...HEADERS },
    body: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escapeHtml(title)}</title><style>${STYLE}</style></head><body>${body}</body></html>`,
  };
}

/**
 * The application's name as it may stand on the page. Anyone can register one, so characters that
 * are not visible are left out: they can turn the writing direction or push lines apart.
 */
export function displayName(clientName: string): string {
  const visible = clientName
    .replace(/[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return [...visible].slice(0, 80).join("") || "an application without a name";
}

/** Where the browser goes after Connect, as a person reads it. */
function destination(redirectUri: string): { host: string; note: string } {
  const { hostname, host } = new URL(redirectUri);
  return ["127.0.0.1", "[::1]", "localhost"].includes(hostname)
    ? { host: hostname, note: " (this computer)" }
    : { host, note: "" };
}

function connectPage(
  httpStatus: number,
  view: {
    id: string;
    page: ConnectPage;
    status: KiroKeyStatus;
    config: FacadeConfig;
    problem?: string;
  },
): FacadeResponse {
  const { signIn, login } = view.page;
  // The name is the application's own claim and may say anything, another host included. The host it
  // really sends the browser to stands apart from it, in a sentence of the page's own.
  const name = displayName(signIn.clientName);
  const { host, note } = destination(signIn.redirectUri);
  const since = view.status.stored && view.status.since;
  const label = view.status.stored
    ? `Kiro key: stored${since ? ` on ${since.toISOString().slice(0, 10)}` : ""}`
    : "Kiro key: none yet";
  const signOut = appendQuery(`${view.config.cognitoDomain}/logout`, {
    client_id: view.config.cognitoClientId,
    logout_uri: `${publicBase(view.config)}${SIGNED_OUT_PATH}`,
  });
  return html(
    httpStatus,
    `Connect to ${host}`,
    `<h1>Connect <bdi>${escapeHtml(name)}</bdi></h1>
<p>as <strong>${escapeHtml(login.email)}</strong></p>
<p>Sends you on to <strong>${escapeHtml(host)}</strong>${note}</p>
${view.problem ? `<p role="alert">${escapeHtml(view.problem)}</p>` : ""}
<form method="post" action="${CONNECT_PATH}">
<input type="hidden" name="id" value="${escapeHtml(view.id)}">
<label for="key">${escapeHtml(label)}</label>
<input id="key" name="key" placeholder="${view.status.stored ? "ksk_… to replace it" : "ksk_…"}" autocomplete="off" autocapitalize="off" spellcheck="false"${view.status.stored ? "" : " required"}>
<button type="submit">Connect</button>
<a href="${escapeHtml(signOut)}">Not you? Sign out</a>
</form>`,
  );
}

function withBranch(res: FacadeResponse, branch: string): FacadeResponse {
  res.logContext = { branch };
  return res;
}
