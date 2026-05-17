/**
 * OAuth credential storage using the existing OS keychain.
 * Stores OAuth credentials as a JSON blob under the "chatgpt-oauth" account.
 */

import { invoke } from "@tauri-apps/api/core";
import { KEYRING_SERVICE } from "../config";
import { refreshOAuthToken } from "./oauth-client";
import { OAuthRequestError, type OAuthCredentials } from "./oauth-types";
import { redactSensitive } from "./redact";

const OAUTH_KEYRING_ACCOUNT = "chatgpt-oauth";

let refreshLock: Promise<OAuthCredentials | null> = Promise.resolve(null);
let cachedCredentials: OAuthCredentials | null | undefined;

/** Read stored OAuth credentials from the OS keychain. */
export async function getOAuthCredentials(
  forceRefresh = false,
): Promise<OAuthCredentials | null> {
  if (!forceRefresh && cachedCredentials !== undefined) return cachedCredentials;

  try {
    const raw = await invoke<string | null>("secrets_get", {
      service: KEYRING_SERVICE,
      account: OAUTH_KEYRING_ACCOUNT,
    });
    if (!raw) {
      cachedCredentials = null;
      return null;
    }
    cachedCredentials = JSON.parse(raw) as OAuthCredentials;
    return cachedCredentials;
  } catch {
    cachedCredentials = null;
    return null;
  }
}

/** Store OAuth credentials in the OS keychain as a JSON blob. */
export async function setOAuthCredentials(creds: OAuthCredentials): Promise<void> {
  await invoke("secrets_set", {
    service: KEYRING_SERVICE,
    account: OAUTH_KEYRING_ACCOUNT,
    password: JSON.stringify(creds),
  });
  cachedCredentials = creds;
}

/** Delete stored OAuth credentials. */
export async function clearOAuthCredentials(): Promise<void> {
  refreshLock = refreshLock.then(() => deleteOAuthCredentials());
  await refreshLock;
}

async function deleteOAuthCredentials(): Promise<null> {
  cachedCredentials = null;
  try {
    await invoke("secrets_delete", {
      service: KEYRING_SERVICE,
      account: OAUTH_KEYRING_ACCOUNT,
    });
  } catch {
    // already absent — fine
  }
  return null;
}

/**
 * Get a valid (non-expired) access token, refreshing if necessary.
 *
 * 1. Check if token is expired
 * 2. If expired, refresh using the refresh token
 * 3. Store the new credentials
 * 4. Return the new access token
 *
 * Returns null if no credentials exist or refresh fails.
 */
export function getValidAccessToken(): Promise<string | null> {
  return getValidOAuthCredentials().then((creds) => creds?.access ?? null);
}

export function getValidOAuthCredentials(): Promise<OAuthCredentials | null> {
  refreshLock = refreshLock.then(() => doRefresh()).catch(() => null);
  return refreshLock;
}

async function doRefresh(): Promise<OAuthCredentials | null> {
  const creds = await getOAuthCredentials();
  if (!creds) return null;

  // Not expired yet (with 60s buffer) — return as-is
  if (Date.now() < creds.expires - 60_000) {
    return creds;
  }

  // Token expired — try to refresh
  try {
    const newCreds = await refreshOAuthToken(creds.refresh, undefined, creds);
    await setOAuthCredentials(newCreds);
    return newCreds;
  } catch (error) {
    console.error(
      "OAuth token refresh failed:",
      redactSensitive(error instanceof Error ? error.message : String(error)),
    );
    // Only clear credentials for structured auth failures. Network errors should
    // not wipe the session — the user can retry. Before clearing, re-read the
    // keychain in case another window already rotated the one-time refresh token.
    if (error instanceof OAuthRequestError && error.isAuthFailure) {
      const latest = await getOAuthCredentials(true);
      if (latest && Date.now() < latest.expires - 60_000) {
        return latest;
      }
      if (latest && latest.refresh !== creds.refresh) {
        try {
          const newCreds = await refreshOAuthToken(
            latest.refresh,
            undefined,
            latest,
          );
          await setOAuthCredentials(newCreds);
          return newCreds;
        } catch {}
      }
      await deleteOAuthCredentials();
    }
    return null;
  }
}
