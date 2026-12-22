/**
 * GET /oauth/callback.
 *
 * Cognito redirects here after managed login, twice for each connection (sign-in.ts). We locate the
 * OAUTH#TX by the upstream `state`, refuse a browser that did not start the sign-in, consume the TX
 * (the state is single-use) and exchange the Cognito authorization code using the facade's OWN PKCE
 * verifier.
 *
 * First round: the tokens only tell who is there. They are thrown away, and the browser goes to the
 * connect page. Second round: when it is still the login the page showed, envelope-encrypt the
 * Cognito token set with KMS into a one-time OAUTH#CODE item (sha256(code) key, 60 s TTL, bound to
 * client_id/redirect_uri/client code_challenge), then redirect to the client's redirect_uri with OUR
 * code, the original client state, and iss=publicBaseUrl (so the client's RFC 9207 check against
 * the advertised AS issuer passes). For another login the page is shown again.
 */

import type { Repository } from "@nikovirtala/kiro-remote-core";
import type { CognitoPort } from "./cognito.ts";
import type { FacadeConfig } from "./config.ts";
import { openConnectPage } from "./connect.ts";
import type { KmsPort } from "./kms.ts";
import { generateOpaqueToken, sha256Hex } from "./pkce.ts";
import {
  type AuthorizeTxData,
  appendQuery,
  endCookie,
  loginOf,
  publicBase,
  sameBrowser,
} from "./sign-in.ts";
import {
  errorPageResponse,
  type FacadeRequest,
  type FacadeResponse,
  redirectResponse,
} from "./types.ts";

export interface CallbackDeps {
  config: FacadeConfig;
  repo: Repository;
  cognito: CognitoPort;
  kms: KmsPort;
  generateCode?: () => string;
}

export async function handleCallback(
  req: FacadeRequest,
  deps: CallbackDeps,
): Promise<FacadeResponse> {
  const q = req.query;
  const upstreamState = q.state;
  if (!upstreamState) {
    return withBranch(
      errorPageResponse(400, "invalid_request", "state is required"),
      "missing_state",
    );
  }

  // An unknown, used or expired transaction and one of another browser get the same answer: there
  // is no redirect target to trust. The other browser's sign-in is left as it is.
  const notFound = (branch: string): FacadeResponse =>
    withBranch(
      errorPageResponse(400, "invalid_request", "authorization transaction not found or expired"),
      branch,
    );
  const found = await deps.repo.getOAuthTx(upstreamState);
  if (!found) {
    return notFound("tx_not_found");
  }
  if (!sameBrowser(req, found.data as unknown as AuthorizeTxData)) {
    return notFound("other_browser");
  }
  // Consume the transaction (a conditional delete that returns it): the state
  // is single-use, so a replayed callback finds nothing and is refused exactly
  // like an unknown state. This applies to every outcome below, including an
  // upstream error: the transaction is spent once its state has come back.
  const tx = await deps.repo.consumeOAuthTx(upstreamState);
  if (!tx) {
    return notFound("tx_not_found");
  }
  const data = tx.data as unknown as AuthorizeTxData;

  /** Hand the browser back to the client. The sign-in is over, so its cookie goes. */
  const toClient = (params: Record<string, string>, branch: string): FacadeResponse => {
    const res = redirectResponse(
      appendQuery(data.redirectUri, {
        ...params,
        iss: publicBase(deps.config),
        ...(data.clientState ? { state: data.clientState } : {}),
      }),
    );
    res.headers["set-cookie"] = endCookie(data);
    return withBranch(res, branch);
  };

  // Upstream (Cognito) error: we know the client's redirect_uri from the TX,
  // so surface it there with the original client state.
  if (q.error) {
    return toClient(
      { error: q.error, error_description: q.error_description ?? "authorization failed" },
      "upstream_error",
    );
  }

  const code = q.code;
  if (!code) {
    return withBranch(
      errorPageResponse(400, "invalid_request", "code is required"),
      "missing_code",
    );
  }

  let tokenSet: Awaited<ReturnType<CognitoPort["exchangeCode"]>>;
  try {
    tokenSet = await deps.cognito.exchangeCode({
      code,
      redirectUri: `${publicBase(deps.config)}/oauth/callback`,
      codeVerifier: data.cognitoVerifier,
    });
  } catch {
    return toClient(
      { error: "server_error", error_description: "token exchange failed" },
      "exchange_failed",
    );
  }

  const login = loginOf(tokenSet.id_token, deps.config.cognitoClientId);
  if (!login) {
    return toClient(
      { error: "server_error", error_description: "the login has no email address" },
      "login_unknown",
    );
  }
  if (data.confirmedLogin !== login.userId) {
    const { cognitoVerifier: _verifier, confirmedLogin, ...signIn } = data;
    return withBranch(
      await openConnectPage(deps, signIn, login),
      confirmedLogin === undefined ? "connect_page" : "other_login",
    );
  }

  const ourCode = (deps.generateCode ?? generateOpaqueToken)();
  const encryptedTokens = await deps.kms.encrypt(JSON.stringify(tokenSet));
  await deps.repo.putOAuthCode(sha256Hex(ourCode), {
    encryptedTokens,
    clientId: data.clientId,
    redirectUri: data.redirectUri,
    codeChallenge: data.clientCodeChallenge,
  });
  return toClient({ code: ourCode }, "success");
}

/**
 * Attach a NON-SECRET branch breadcrumb to a callback response so the api
 * adapter can log WHICH control-flow path the pure handler took, without the
 * handler needing a logger and without exposing any code/state/verifier/URL.
 */
function withBranch(res: FacadeResponse, branch: string): FacadeResponse {
  res.logContext = { branch };
  return res;
}
