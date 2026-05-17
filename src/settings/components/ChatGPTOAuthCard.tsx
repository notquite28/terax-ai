import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { logoutChatGPT, loginWithChatGPT } from "@/modules/ai/lib/oauth-flow";
import { getOAuthCredentials } from "@/modules/ai/lib/oauth-storage";
import type { OAuthCredentials } from "@/modules/ai/lib/oauth-types";
import { emitKeysChanged } from "@/modules/settings/store";
import { useEffect, useState } from "react";
import { ProviderIcon } from "./ProviderIcon";

type OAuthStatus = "loading" | "connected" | "expired" | "disconnected";

function getStatus(creds: OAuthCredentials | null): OAuthStatus {
  if (!creds) return "disconnected";
  // Consider expired if within 5 minutes of expiry (refresh will handle it,
  // but show the user it's about to expire).
  if (Date.now() >= creds.expires - 5 * 60_000) return "expired";
  return "connected";
}

export function ChatGPTOAuthCard() {
  const [creds, setCreds] = useState<OAuthCredentials | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [initializing, setInitializing] = useState(true);

  useEffect(() => {
    getOAuthCredentials()
      .then(setCreds)
      .finally(() => setInitializing(false));
  }, []);

  const status = getStatus(creds);

  const handleLogin = async () => {
    setLoading(true);
    setError(null);
    try {
      await loginWithChatGPT();
      const newCreds = await getOAuthCredentials();
      setCreds(newCreds);
      await emitKeysChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Login failed");
    } finally {
      setLoading(false);
    }
  };

  const handleLogout = async () => {
    await logoutChatGPT();
    setCreds(null);
    setError(null);
    await emitKeysChanged();
  };

  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border/60 bg-card/60 px-3 py-2.5">
      <div className="flex items-center gap-2">
        <ProviderIcon provider="chatgpt" size={15} />
        <span className="text-[12.5px] font-medium">ChatGPT</span>
        {status === "connected" && (
          <Badge
            variant="outline"
            className="ml-1 h-4 gap-1 border-emerald-500/40 bg-emerald-500/10 px-1.5 text-[10px] text-emerald-700 dark:text-emerald-300"
          >
            Connected
          </Badge>
        )}
        {status === "expired" && (
          <Badge
            variant="outline"
            className="ml-1 h-4 gap-1 border-amber-500/40 bg-amber-500/10 px-1.5 text-[10px] text-amber-700 dark:text-amber-300"
          >
            Expired
          </Badge>
        )}
        <span className="ml-auto text-[10.5px] text-muted-foreground">
          Plus/Pro subscription
        </span>
      </div>

      <div className="flex items-center gap-1.5">
        {initializing && (
          <span className="text-[10.5px] text-muted-foreground">Loading…</span>
        )}

        {!initializing && status === "disconnected" && (
          <Button
            size="sm"
            onClick={() => void handleLogin()}
            disabled={loading}
            className="h-7 gap-1.5 px-3 text-[11px]"
          >
            {loading ? <Spinner className="size-3" /> : null}
            Log in with ChatGPT
          </Button>
        )}

        {!initializing && status === "expired" && (
          <Button
            size="sm"
            onClick={() => void handleLogin()}
            disabled={loading}
            className="h-7 gap-1.5 px-3 text-[11px]"
          >
            {loading ? <Spinner className="size-3" /> : null}
            Re-connect
          </Button>
        )}

        {!initializing && status === "connected" && (
          <Button
            size="sm"
            variant="outline"
            onClick={() => void handleLogout()}
            className="h-7 px-3 text-[11px]"
          >
            Disconnect
          </Button>
        )}

        {error && (
          <span className="ml-2 text-[10.5px] text-destructive">{error}</span>
        )}
      </div>
    </div>
  );
}
