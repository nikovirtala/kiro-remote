/**
 * One sign-in, from the assistant's request to the code it gets back: what the facade keeps on the
 * server between the requests, and the cookie that ties them to one browser.
 *
 * The browser goes to Cognito twice. The first round tells who is there; the connect page then
 * shows it (connect.ts). The second round, after Connect, gets the tokens the assistant receives,
 * and only for the login that was on the page.
 *
 * Without the cookie, someone could sign in as themselves, stop halfway and send the address to the
 * owner, who would then store their Kiro key for a stranger. Each sign-in has a cookie of its own,
 * so two at the same time do not get in each other's way.
 */

import type { Repository } from "@nikovirtala/kiro-remote-core";
import type { FacadeConfig } from "./config.ts";
import { generateCodeVerifier, generateOpaqueToken, s256Challenge, sha256Hex } from "./pkce.ts";
import type { FacadeRequest } from "./types.ts";

/** What stays the same for the whole sign-in. */
export interface SignIn {
  clientId: string;
  /** The application's own name for itself. Shown to the person, with the host it redirects to. */
  clientName: string;
  redirectUri: string;
  clientState: string | null;
  clientCodeChallenge: string;
  /**
   * The EFFECTIVE upstream scope string actually sent to Cognito (the resolved
   * set the facade forwarded), NOT the raw scope the downstream client asked for.
   */
  scope: string;
  resource: string;
  createdAt: number;
  /** Names the sign-in's cookie. */
  browserId: string;
  /** SHA-256 of the cookie's value. */
  browserHash: string;
}

/** The data persisted in the OAUTH#TX item: one round to Cognito and back. */
export interface AuthorizeTxData extends SignIn {
  /** The facade's OWN verifier used for the upstream Cognito code exchange. */
  cognitoVerifier: string;
  /** Second round only: the login that was on the connect page when Connect was chosen. */
  confirmedLogin?: string;
}

/** Injectable secret generators for deterministic tests. */
export interface SignInSecrets {
  generateState?: () => string;
  generateVerifier?: () => string;
}

export function appendQuery(uri: string, params: Record<string, string>): string {
  const url = new URL(uri);
  for (const [k, v] of Object.entries(params)) {
    url.searchParams.set(k, v);
  }
  return url.toString();
}

/** The public origin without a trailing slash. */
export const publicBase = (config: FacadeConfig): string =>
  config.publicBaseUrl.replace(/\/+$/, "");

/** Store a round and return the Cognito address to send the browser to. */
export async function startRound(
  deps: { config: FacadeConfig; repo: Repository } & SignInSecrets,
  signIn: SignIn,
  confirmedLogin?: string,
): Promise<string> {
  const state = (deps.generateState ?? generateOpaqueToken)();
  const cognitoVerifier = (deps.generateVerifier ?? generateCodeVerifier)();
  const data: AuthorizeTxData = {
    ...signIn,
    cognitoVerifier,
    ...(confirmedLogin !== undefined ? { confirmedLogin } : {}),
  };
  // The TX id is bound to the upstream state so /oauth/callback can locate it.
  await deps.repo.putOAuthTx(state, { ...data });
  return appendQuery(`${deps.config.cognitoDomain}/oauth2/authorize`, {
    response_type: "code",
    client_id: deps.config.cognitoClientId,
    redirect_uri: `${publicBase(deps.config)}/oauth/callback`,
    scope: signIn.scope,
    state,
    code_challenge: s256Challenge(cognitoVerifier),
    code_challenge_method: "S256",
  });
}

/* --------------------------------- cookie --------------------------------- */

/** Long enough for a sign-in, the page and the second round, each with its own 10 minute limit. */
const COOKIE_MAX_AGE_SECONDS = 30 * 60;

const cookieName = (browserId: string): string => `__Host-kiro-connect-${browserId}`;
const COOKIE_ATTRIBUTES = "Path=/; Secure; HttpOnly; SameSite=Lax";

/** Tie a new sign-in to the browser that asks for it. */
export function newBrowserBinding(): {
  browserId: string;
  browserHash: string;
  setCookie: string;
} {
  const browserId = generateOpaqueToken().slice(0, 16);
  const value = generateOpaqueToken();
  return {
    browserId,
    browserHash: sha256Hex(value),
    setCookie: `${cookieName(browserId)}=${value}; Max-Age=${COOKIE_MAX_AGE_SECONDS}; ${COOKIE_ATTRIBUTES}`,
  };
}

/** The `Set-Cookie` value that ends a sign-in's cookie. */
export const endCookie = (signIn: SignIn): string =>
  `${cookieName(signIn.browserId)}=; Max-Age=0; ${COOKIE_ATTRIBUTES}`;

/** Whether the request comes from the browser that started this sign-in. */
export function sameBrowser(req: FacadeRequest, signIn: SignIn): boolean {
  if (!signIn.browserId || !signIn.browserHash) {
    return false;
  }
  const name = cookieName(signIn.browserId);
  for (const pair of (req.headers.cookie ?? "").split(";")) {
    const at = pair.indexOf("=");
    if (at > 0 && pair.slice(0, at).trim() === name) {
      return sha256Hex(pair.slice(at + 1).trim()) === signIn.browserHash;
    }
  }
  return false;
}

/* ---------------------------------- login ---------------------------------- */

/** The login behind a Cognito token set. */
export interface Login {
  /** The Cognito `sub`: what a session stores as `createdBy`. */
  userId: string;
  email: string;
}

/**
 * Who signed in, from the ID token. It comes straight from Cognito's token endpoint over TLS, in
 * exchange for a code and our own verifier, so its signature does not have to be checked
 * (OpenID Connect Core 3.1.3.7). Null when it does not say what the page has to show.
 */
export function loginOf(idToken: string | undefined, cognitoClientId: string): Login | null {
  let claims: Record<string, unknown>;
  try {
    claims = JSON.parse(Buffer.from(idToken?.split(".")[1] ?? "", "base64url").toString("utf8"));
  } catch {
    return null;
  }
  const { sub, email, aud } = claims ?? {};
  return typeof sub === "string" &&
    sub &&
    typeof email === "string" &&
    email &&
    aud === cognitoClientId
    ? { userId: sub, email }
    : null;
}
