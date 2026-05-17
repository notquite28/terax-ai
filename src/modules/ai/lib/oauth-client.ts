/**
 * OAuth client for OpenAI / ChatGPT token exchange and refresh.
 * All HTTP calls are done from the webview (CSP allows HTTPS to any host).
 */

import { CHATGPT_OAUTH_CONFIG } from "../config";
import { extractAccountId } from "./jwt";
import { generatePKCE, generateState } from "./pkce";
import { proxyFetch } from "./proxyFetch";
import {
  OAuthRequestError,
  type OAuthCredentials,
  type OAuthProviderConfig,
} from "./oauth-types";

async function readOAuthError(
  response: Response,
  fallback: string,
): Promise<OAuthRequestError> {
  const text = await response.text().catch(() => "");
  let code: string | undefined;
  let message = text;
  try {
    const body = JSON.parse(text) as {
      error?: string | { code?: string; message?: string; type?: string };
      error_description?: string;
    };
    if (typeof body.error === "string") {
      code = body.error;
      message = body.error_description ?? body.error;
    } else if (body.error) {
      code = body.error.code ?? body.error.type;
      message = body.error.message ?? body.error.type ?? text;
    }
  } catch {}
  return new OAuthRequestError(
    `${fallback} (${response.status}): ${message}`,
    response.status,
    code,
  );
}

/**
 * Prepare an OAuth authorization flow:
 * 1. Generate PKCE verifier + challenge
 * 2. Generate random state
 * 3. Build the full authorization URL
 */
export async function prepareOAuthFlow(
  config: OAuthProviderConfig = CHATGPT_OAUTH_CONFIG,
  originator = "terax",
): Promise<{ verifier: string; state: string; url: string }> {
  const { verifier, challenge } = await generatePKCE();
  const state = generateState();

  const url = new URL(config.authorizeUrl);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", config.clientId);
  url.searchParams.set("redirect_uri", config.redirectUri);
  url.searchParams.set("scope", config.scope);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", state);
  url.searchParams.set("id_token_add_organizations", "true");
  url.searchParams.set("codex_cli_simplified_flow", "true");
  url.searchParams.set("originator", originator);

  return { verifier, state, url: url.toString() };
}

/**
 * Exchange an authorization code for OAuth tokens.
 * Called after the browser redirect delivers the code.
 */
export async function exchangeCode(
  code: string,
  verifier: string,
  config: OAuthProviderConfig = CHATGPT_OAUTH_CONFIG,
): Promise<OAuthCredentials> {
  const response = await proxyFetch(config.tokenUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: config.clientId,
      code,
      code_verifier: verifier,
      redirect_uri: config.redirectUri,
    }),
  });

  if (!response.ok) {
    throw await readOAuthError(response, "Token exchange failed");
  }

  const json = (await response.json()) as {
    id_token?: string;
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    account_id?: string;
    chatgpt_account_id?: string;
  };

  if (
    !json.access_token ||
    !json.refresh_token ||
    typeof json.expires_in !== "number"
  ) {
    throw new Error("Token exchange response missing required fields");
  }

  const accountId =
    (json.id_token
      ? extractAccountId(json.id_token, config.jwtClaimPath)
      : null) ??
    extractAccountId(json.access_token, config.jwtClaimPath) ??
    json.chatgpt_account_id ??
    json.account_id ??
    null;

  return {
    id: json.id_token,
    access: json.access_token,
    refresh: json.refresh_token,
    expires: Date.now() + json.expires_in * 1000,
    accountId,
  };
}

/**
 * Refresh an expired access token using the refresh token.
 * OpenAI rotates refresh tokens — the new one replaces the old one.
 */
export async function refreshOAuthToken(
  refreshToken: string,
  config: OAuthProviderConfig = CHATGPT_OAUTH_CONFIG,
  previous?: Pick<OAuthCredentials, "id" | "accountId">,
): Promise<OAuthCredentials> {
  const response = await proxyFetch(config.tokenUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: config.clientId,
    }),
  });

  if (!response.ok) {
    throw await readOAuthError(response, "Token refresh failed");
  }

  const json = (await response.json()) as {
    id_token?: string;
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    account_id?: string;
    chatgpt_account_id?: string;
  };

  if (
    !json.access_token ||
    !json.refresh_token ||
    typeof json.expires_in !== "number"
  ) {
    throw new Error("Token refresh response missing required fields");
  }

  const idToken = json.id_token ?? previous?.id;
  const accountId =
    (idToken ? extractAccountId(idToken, config.jwtClaimPath) : null) ??
    extractAccountId(json.access_token, config.jwtClaimPath) ??
    json.chatgpt_account_id ??
    json.account_id ??
    previous?.accountId ??
    null;

  return {
    id: idToken,
    access: json.access_token,
    refresh: json.refresh_token,
    expires: Date.now() + json.expires_in * 1000,
    accountId,
  };
}
