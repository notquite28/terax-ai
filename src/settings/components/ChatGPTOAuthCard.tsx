import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { IS_LINUX } from "@/lib/platform";
import {
  cancelChatGPTLogin,
  isChatGPTOAuthPortAvailable,
  logoutChatGPT,
  loginWithChatGPT,
  releaseChatGPTOAuthPort,
} from "@/modules/ai/lib/oauth-flow";
import {
  refreshChatGPTStatus,
  useChatStore,
} from "@/modules/ai/store/chatStore";
import { emitKeysChanged } from "@/modules/settings/store";
import { useEffect, useState } from "react";
import { ProviderIcon } from "./ProviderIcon";

export function ChatGPTOAuthCard() {
  const connected = useChatStore((s) => s.chatgptConnected);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [initializing, setInitializing] = useState(true);
  const [portReady, setPortReady] = useState(false);
  const [checkingPort, setCheckingPort] = useState(true);

  useEffect(() => {
    let alive = true;
    const refresh = async () => {
      await refreshChatGPTStatus();
      const ready = await isChatGPTOAuthPortAvailable();
      if (!alive) return;
      setPortReady(ready);
      setCheckingPort(false);
      setInitializing(false);
    };
    void refresh();
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (connected || loading || checkingPort || portReady) return;
    const timer = window.setInterval(() => {
      void isChatGPTOAuthPortAvailable().then((ready) => {
        setPortReady(ready);
        if (ready) setError(null);
      });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [checkingPort, connected, loading, portReady]);

  const handleLogin = async () => {
    if (loading) {
      await cancelChatGPTLogin();
      setLoading(false);
      setError(null);
      return;
    }

    setLoading(true);
    setError(null);
    try {
      setCheckingPort(true);
      const ready = await releaseChatGPTOAuthPort();
      setPortReady(ready);
      setCheckingPort(false);
      if (!ready) {
        setError(
          "OAuth callback ports are still in use. Close the conflicting process and retry.",
        );
        return;
      }
      await loginWithChatGPT();
      await refreshChatGPTStatus();
      await emitKeysChanged();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes("OAuth callback port")) setPortReady(false);
      if (message !== "OAuth login cancelled") setError(message);
    } finally {
      setLoading(false);
      setCheckingPort(false);
    }
  };

  const handleLogout = async () => {
    await logoutChatGPT();
    await refreshChatGPTStatus();
    setError(null);
    await emitKeysChanged();
  };

  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border/60 bg-card/60 px-3 py-2.5">
      <div className="flex items-center gap-2">
        <ProviderIcon provider="chatgpt" size={15} />
        <span className="text-[12.5px] font-medium">ChatGPT</span>
        {connected && (
          <Badge
            variant="outline"
            className="ml-1 h-4 gap-1 border-emerald-500/40 bg-emerald-500/10 px-1.5 text-[10px] text-emerald-700 dark:text-emerald-300"
          >
            Connected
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

        {!initializing && IS_LINUX && !connected && (
          <p className="text-[10.5px] leading-snug text-amber-600 dark:text-amber-300">
            Linux stores ChatGPT OAuth credentials in a local app-data file with user-only permissions.
          </p>
        )}

        {!initializing && !connected && (
          <Button
            size="sm"
            onClick={() => void handleLogin()}
            disabled={!loading && (checkingPort || !portReady)}
            className="h-7 gap-1.5 px-3 text-[11px]"
          >
            {loading || checkingPort ? <Spinner className="size-3" /> : null}
            {loading
              ? "Cancel login"
              : checkingPort
                ? "Checking port..."
                : portReady
                  ? "Log in with ChatGPT"
                  : "Waiting for callback port"}
          </Button>
        )}

        {!initializing && connected && (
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
