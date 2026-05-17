/**
 * OAuth credential types for providers that use token-based auth
 * (e.g., ChatGPT via OpenAI OAuth) instead of static API keys.
 */

/** Credentials returned by an OAuth token exchange or refresh. */
export type OAuthCredentials = {
  /** OpenID token carrying ChatGPT account/profile claims. */
  id?: string;
  /** Bearer access token (JWT). */
  access: string;
  /** Refresh token — rotated on each refresh (one-time use). */
  refresh: string;
  /** Token expiry as Unix timestamp (ms since epoch). */
  expires: number;
  /** Provider-specific ChatGPT workspace/account ID when present in token claims. */
  accountId: string | null;
};

/** OAuth endpoint configuration for a provider. */
export type OAuthProviderConfig = {
  clientId: string;
  authorizeUrl: string;
  tokenUrl: string;
  redirectUri: string;
  scope: string;
  /** JWT claim path containing provider-specific fields. */
  jwtClaimPath: string;
};

/** Structured OAuth request failure. Avoid branching on translated/free-form messages. */
export class OAuthRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = "OAuthRequestError";
  }

  get isAuthFailure(): boolean {
    return (
      this.status === 401 ||
      this.status === 403 ||
      this.code === "invalid_grant"
    );
  }
}
