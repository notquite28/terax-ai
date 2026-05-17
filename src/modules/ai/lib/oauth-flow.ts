/**
 * Full OAuth login flow orchestrator for ChatGPT.
 *
 * Ties together: PKCE generation → Rust callback server → browser open →
 * code exchange → credential storage.
 */

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { openUrl } from "@tauri-apps/plugin-opener";
import { CHATGPT_OAUTH_CONFIG, getChatGPTOAuthRedirectUri } from "../config";
import {
  buildOAuthAuthorizeUrl,
  exchangeCode,
  prepareOAuthFlow,
} from "./oauth-client";
import { clearOAuthCredentials, setOAuthCredentials } from "./oauth-storage";

const CALLBACK_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes
let loginPromise: Promise<void> | null = null;
let cancelLogin: (() => void) | null = null;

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
    cancelLogin = null;
  });
  return loginPromise;
}

export async function cancelChatGPTLogin(): Promise<void> {
  const pending = loginPromise;
  const cancel = cancelLogin;
  if (cancel) {
    cancel();
    await pending?.catch(() => {});
    return;
  }

  await invoke("oauth_stop_callback_server").catch(() => {});
}

export async function isChatGPTOAuthPortAvailable(): Promise<boolean> {
  return invoke<boolean>("oauth_callback_port_available");
}

export async function releaseChatGPTOAuthPort(
  timeoutMs = 1500,
): Promise<boolean> {
  await cancelChatGPTLogin();
  const deadline = Date.now() + timeoutMs;
  do {
    if (await isChatGPTOAuthPortAvailable()) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  return false;
}

async function runLoginWithChatGPT(): Promise<void> {
  let cancelled = false;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let unlisten: (() => void) | undefined;
  let rejectCode: ((error: Error) => void) | undefined;

  const cleanupCallback = () => {
    if (timeout) {
      clearTimeout(timeout);
      timeout = undefined;
    }
    unlisten?.();
    unlisten = undefined;
  };
  const throwIfCancelled = () => {
    if (cancelled) throw new Error("OAuth login cancelled");
  };

  cancelLogin = () => {
    cancelled = true;
    cleanupCallback();
    rejectCode?.(new Error("OAuth login cancelled"));
    void invoke("oauth_stop_callback_server").catch(() => {});
  };

  try {
    // Step 1: Prepare PKCE + state.
    const { verifier, state, challenge } = await prepareOAuthFlow();
    throwIfCancelled();

    // Step 2: Start Rust callback server and use the port it actually bound.
    const port = await invoke<number>("oauth_start_callback_server", {
      expectedState: state,
    });
    throwIfCancelled();
    const redirectUri = getChatGPTOAuthRedirectUri(port);
    const url = buildOAuthAuthorizeUrl(
      CHATGPT_OAUTH_CONFIG,
      state,
      challenge,
      "terax",
      redirectUri,
    );

    // Step 3: Listen for the callback event
    let resolveCode!: (code: string) => void;
    const codePromise = new Promise<string>((resolve, reject) => {
      resolveCode = resolve;
      rejectCode = reject;
      timeout = setTimeout(() => {
        cleanupCallback();
        reject(new Error("OAuth login timed out after 5 minutes"));
      }, CALLBACK_TIMEOUT_MS);
    });
    void codePromise.catch(() => {});

    unlisten = await listen<{ code?: string; error?: string; state?: string }>(
      "terax://oauth-callback",
      (event) => {
        if (event.payload.state !== state) return;
        cleanupCallback();

        if (event.payload.error) {
          rejectCode?.(new Error(event.payload.error));
          return;
        }

        if (event.payload.code) {
          resolveCode(event.payload.code);
        } else {
          rejectCode?.(new Error("No authorization code in callback"));
        }
      },
    );
    throwIfCancelled();

    // Step 4: Open browser to the authorization URL
    await openUrl(url);

    // Step 5: Wait for callback (resolves when Rust emits the event)
    const code = await codePromise;

    // Step 6: Exchange code for tokens
    const credentials = await exchangeCode(
      code,
      verifier,
      CHATGPT_OAUTH_CONFIG,
      redirectUri,
    );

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
