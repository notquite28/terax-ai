/**
 * Minimal JWT payload decoder (no signature verification).
 * Used to extract chatgpt_account_id from OpenAI access tokens.
 */

/** Decode the payload section of a JWT into a plain object. */
export function decodeJwtPayload(token: string): Record<string, unknown> | null {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const payload = parts[1]!;
    const normalized = payload.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized + "===".slice((4 - (normalized.length % 4)) % 4);
    const decoded = atob(padded);
    return JSON.parse(decoded);
  } catch {
    return null;
  }
}

function stringClaim(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function objectClaim(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : null;
}

function resolveClaimPath(
  payload: Record<string, unknown>,
  claimPath: string,
): Record<string, unknown> | null {
  // Prefer exact keys first because OpenAI uses URL-like claim names such as
  // `https://api.openai.com/auth`, which contain dots but are not nested paths.
  const exact = objectClaim(payload[claimPath]);
  if (exact) return exact;

  let current: unknown = payload;
  for (const segment of claimPath.split(".")) {
    const obj = objectClaim(current);
    if (!obj) return null;
    current = obj[segment];
  }
  return objectClaim(current);
}

/** Extract the `chatgpt_account_id` from an OpenAI JWT. */
export function extractAccountId(
  accessToken: string,
  claimPath: string,
): string | null {
  const payload = decodeJwtPayload(accessToken);
  if (!payload) return null;

  const auth = resolveClaimPath(payload, claimPath);
  return (
    stringClaim(auth?.chatgpt_account_id) ??
    stringClaim(auth?.account_id) ??
    stringClaim(payload.chatgpt_account_id) ??
    stringClaim(payload.account_id)
  );
}
