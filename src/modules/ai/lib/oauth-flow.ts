/**
 * Full OAuth login flow orchestrator for ChatGPT.
 *
 * Ties together: PKCE generation → Rust callback server → browser open →
 * code exchange → credential storage.
 */

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { openUrl } from "@tauri-apps/plugin-opener";
import { CHATGPT_OAUTH_CONFIG } from "../config";
import { exchangeCode, prepareOAuthFlow } from "./oauth-client";
import { clearOAuthCredentials, setOAuthCredentials } from "./oauth-storage";

const CALLBACK_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes
let loginPromise: Promise<void> | null = null;

/**
 * Execute the full ChatGPT OAuth login flow.
 *
 * 1. Generate PKCE + state (frontend, Web Crypto)
 * 2. Start callback server (Rust backend, via invoke)
 * 3. Open browser to authorization URL
 * 4. Listen for callback event from Rust
 * 5. Exchange code for tokens
 * 6. Store credentials in keychain
 */
export async function loginWithChatGPT(): Promise<void> {
  if (loginPromise) return loginPromise;
  loginPromise = runLoginWithChatGPT().finally(() => {
    loginPromise = null;
  });
  return loginPromise;
}

async function runLoginWithChatGPT(): Promise<void> {
  // Step 1: Prepare PKCE + authorization URL
  const { verifier, state, url } = await prepareOAuthFlow(CHATGPT_OAUTH_CONFIG);

  // Step 2: Start Rust callback server
  const port = await invoke<number>("oauth_start_callback_server", {
    expectedState: state,
  });

  // Build the redirect URI with the actual port (in case of fallback)
  const actualRedirectUri = `http://localhost:${port}/auth/callback`;

  // Re-build the URL if the port changed from the default
  let authUrl = url;
  if (port !== 1455) {
    const parsed = new URL(url);
    parsed.searchParams.set("redirect_uri", actualRedirectUri);
    authUrl = parsed.toString();
  }

  // Step 3: Listen for the callback event
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let unlisten: (() => void) | undefined;
  const cleanupCallback = () => {
    if (timeout) {
      clearTimeout(timeout);
      timeout = undefined;
    }
    unlisten?.();
    unlisten = undefined;
  };

  let resolveCode!: (code: string) => void;
  let rejectCode!: (error: Error) => void;
  const codePromise = new Promise<string>((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
    timeout = setTimeout(() => {
      cleanupCallback();
      reject(new Error("OAuth login timed out after 5 minutes"));
    }, CALLBACK_TIMEOUT_MS);
  });

  try {
    unlisten = await listen<{ code?: string; error?: string; state?: string }>(
      "terax://oauth-callback",
      (event) => {
        if (event.payload.state !== state) return;
        cleanupCallback();

        if (event.payload.error) {
          rejectCode(new Error(event.payload.error));
          return;
        }

        if (event.payload.code) {
          resolveCode(event.payload.code);
        } else {
          rejectCode(new Error("No authorization code in callback"));
        }
      },
    );

    // Step 4: Open browser to the authorization URL
    await openUrl(authUrl);

    // Step 5: Wait for callback (resolves when Rust emits the event)
    const code = await codePromise;

    // Step 6: Exchange code for tokens
    const credentials = await exchangeCode(code, verifier, {
      ...CHATGPT_OAUTH_CONFIG,
      redirectUri: actualRedirectUri,
    });

    // Step 7: Store in keychain
    await setOAuthCredentials(credentials);
  } finally {
    cleanupCallback();
    // Step 8: Stop callback server (best-effort)
    await invoke("oauth_stop_callback_server").catch(() => {});
  }
}

/**
 * Log out of ChatGPT — clears stored OAuth credentials.
 */
export async function logoutChatGPT(): Promise<void> {
  await clearOAuthCredentials();
}
