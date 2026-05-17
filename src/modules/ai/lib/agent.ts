import {
  convertToModelMessages,
  stepCountIs,
  streamText,
  type LanguageModel,
  type ModelMessage,
  type UIMessage,
} from "ai";
import {
  DEFAULT_MODEL_ID,
  getModel,
  getModelContextLimit,
  LMSTUDIO_DEFAULT_BASE_URL,
  MAX_AGENT_STEPS,
  providerNeedsKey,
  selectSystemPrompt,
  type ModelId,
  type ProviderId,
} from "../config";
import { buildTools, type ToolContext } from "../tools/tools";
import { compactModelMessagesDetailed } from "./compact";
import type { ProviderKeys } from "./keyring";
import { createProxyFetch } from "./proxyFetch";
import { redactSensitive } from "./redact";

const localProxyFetch = createProxyFetch({ allowPrivateNetwork: true });

const TOOL_LABELS: Record<string, (input: Record<string, unknown>) => string> =
  {
    read_file: (i) => `Reading ${shortPath(i.path)}`,
    list_directory: (i) => `Listing ${shortPath(i.path)}`,
    grep: (i) => `Grepping ${ellipsize(String(i.pattern ?? ""), 40)}`,
    glob: (i) => `Globbing ${ellipsize(String(i.pattern ?? ""), 40)}`,
    edit: (i) => `Editing ${shortPath(i.path)}`,
    multi_edit: (i) => `Editing ${shortPath(i.path)}`,
    write_file: (i) => `Writing ${shortPath(i.path)}`,
    create_directory: (i) => `Creating ${shortPath(i.path)}`,
    bash_run: (i) => `Running ${ellipsize(String(i.command ?? ""), 60)}`,
    bash_background: (i) =>
      `Spawning ${ellipsize(String(i.command ?? ""), 60)}`,
    bash_logs: () => `Reading logs`,
    bash_list: () => `Listing background processes`,
    bash_kill: () => `Stopping background process`,
    suggest_command: (i) =>
      `Suggesting ${ellipsize(String(i.command ?? ""), 60)}`,
    todo_write: (i) =>
      `Updating plan (${Array.isArray(i.todos) ? i.todos.length : 0} items)`,
    run_subagent: (i) => `Spawning ${String(i.type ?? "subagent")} subagent`,
  };

function shortPath(p: unknown): string {
  if (typeof p !== "string") return "";
  const i = p.lastIndexOf("/");
  return i === -1 ? p : p.slice(i + 1);
}

function ellipsize(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

export type BuildModelOptions = {
  modelIdOverride?: string;
  lmstudioBaseURL?: string;
  openaiCompatibleBaseURL?: string;
};

const MODEL_CACHE_CAP = 32;
const modelCache = new Map<string, LanguageModel>();

function rewriteCodexRequestBody(bodyText: string | undefined): string | undefined {
  if (!bodyText) return bodyText;

  try {
    const parsed = JSON.parse(bodyText) as Record<string, unknown>;
    if (!Array.isArray(parsed.input)) return bodyText;

    // Extract system/developer messages from input -> instructions.
    const instructions: string[] = [];
    const filteredInput = parsed.input.filter((item: unknown) => {
      if (
        typeof item === "object" &&
        item !== null &&
        "role" in item &&
        (item.role === "developer" || item.role === "system")
      ) {
        instructions.push(
          typeof (item as Record<string, unknown>).content === "string"
            ? ((item as Record<string, unknown>).content as string)
            : JSON.stringify((item as Record<string, unknown>).content),
        );
        return false;
      }
      return true;
    });

    if (instructions.length > 0) {
      parsed.instructions = instructions.join("\n\n");
    }

    parsed.input = filteredInput.filter(
      (item: unknown) =>
        !(
          typeof item === "object" &&
          item !== null &&
          "type" in item &&
          (item as Record<string, unknown>).type === "item_reference"
        ),
    );

    parsed.store = false;
    parsed.stream = true;
    parsed.tool_choice = parsed.tool_choice ?? "auto";
    parsed.parallel_tool_calls = parsed.parallel_tool_calls ?? true;
    parsed.include = Array.from(
      new Set([
        ...((Array.isArray(parsed.include) ? parsed.include : []) as string[]),
        "reasoning.encrypted_content",
      ]),
    );
    parsed.text = {
      ...(typeof parsed.text === "object" && parsed.text !== null
        ? parsed.text
        : {}),
      verbosity:
        typeof (parsed.text as { verbosity?: unknown } | undefined)?.verbosity ===
        "string"
          ? (parsed.text as { verbosity: string }).verbosity
          : "low",
    };
    parsed.reasoning = {
      ...(typeof parsed.reasoning === "object" && parsed.reasoning !== null
        ? parsed.reasoning
        : {}),
      summary:
        typeof (parsed.reasoning as { summary?: unknown } | undefined)
          ?.summary === "string"
          ? (parsed.reasoning as { summary: string }).summary
          : "auto",
    };

    return JSON.stringify(parsed);
  } catch {
    return bodyText;
  }
}

function newCodexRequestId(): string {
  return typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `terax_${Date.now()}_${Math.random().toString(36).slice(2)}`;
}

function createCodexFetch(): typeof fetch {
  return async (input, init) => {
    const bodyText =
      typeof init?.body === "string"
        ? init.body
        : init?.body
          ? await new Response(init.body).text()
          : undefined;

    const headers = new Headers(init?.headers);
    headers.set("x-client-request-id", newCodexRequestId());

    const resp = await localProxyFetch(input, {
      ...init,
      headers,
      body: rewriteCodexRequestBody(bodyText),
    });

    if (!resp.ok) {
      const text = await resp.clone().text().catch(() => "");
      console.error(
        `[Codex] API error ${resp.status}:`,
        redactSensitive(text).slice(0, 500),
      );
    }

    return resp;
  };
}

function cacheModel(key: string, model: LanguageModel): void {
  if (modelCache.has(key)) modelCache.delete(key);
  modelCache.set(key, model);
  while (modelCache.size > MODEL_CACHE_CAP) {
    const oldest = modelCache.keys().next().value;
    if (!oldest) break;
    modelCache.delete(oldest);
  }
}

export async function buildLanguageModel(
  provider: ProviderId,
  keys: ProviderKeys,
  resolvedModelId: string,
  options: BuildModelOptions = {},
): Promise<LanguageModel> {
  if (providerNeedsKey(provider) && !keys[provider]) {
    throw new Error(
      `No API key configured for ${provider}. Open Settings → AI to add one.`,
    );
  }
  const key = keys[provider] ?? "";
  const lmstudioURL = options.lmstudioBaseURL ?? LMSTUDIO_DEFAULT_BASE_URL;
  const compatURL = options.openaiCompatibleBaseURL ?? "";
  const cacheKey = `${provider} ${key} ${resolvedModelId} ${lmstudioURL} ${compatURL}`;
  const hit = modelCache.get(cacheKey);
  if (hit) {
    modelCache.delete(cacheKey);
    modelCache.set(cacheKey, hit);
    return hit;
  }

  let built: LanguageModel;
  switch (provider) {
    case "openai": {
      const { createOpenAI } = await import("@ai-sdk/openai");
      built = createOpenAI({ apiKey: key })(resolvedModelId);
      break;
    }
    case "anthropic": {
      const { createAnthropic } = await import("@ai-sdk/anthropic");
      built = createAnthropic({ apiKey: key })(resolvedModelId);
      break;
    }
    case "google": {
      const { createGoogleGenerativeAI } = await import("@ai-sdk/google");
      built = createGoogleGenerativeAI({ apiKey: key })(resolvedModelId);
      break;
    }
    case "xai": {
      const { createXai } = await import("@ai-sdk/xai");
      built = createXai({ apiKey: key })(resolvedModelId);
      break;
    }
    case "cerebras": {
      const { createCerebras } = await import("@ai-sdk/cerebras");
      built = createCerebras({ apiKey: key })(resolvedModelId);
      break;
    }
    case "deepseek": {
      const { createOpenAICompatible } =
        await import("@ai-sdk/openai-compatible");
      built = createOpenAICompatible({
        name: "deepseek",
        baseURL: "https://api.deepseek.com",
        apiKey: key,
      })(resolvedModelId);
      break;
    }
    case "groq": {
      const { createGroq } = await import("@ai-sdk/groq");
      built = createGroq({ apiKey: key })(resolvedModelId);
      break;
    }
    case "openrouter": {
      const { createOpenAICompatible } =
        await import("@ai-sdk/openai-compatible");
      built = createOpenAICompatible({
        name: "openrouter",
        baseURL: "https://openrouter.ai/api/v1",
        apiKey: key,
        headers: {
          "HTTP-Referer": "https://terax.ai",
          "X-Title": "Terax",
        },
      })(resolvedModelId);
      break;
    }
    case "openai-compatible": {
      if (!compatURL) {
        throw new Error(
          "OpenAI-compatible provider has no base URL. Set it in Settings → Models.",
        );
      }
      const { createOpenAICompatible } =
        await import("@ai-sdk/openai-compatible");
      built = createOpenAICompatible({
        name: "openai-compatible",
        baseURL: compatURL,
        apiKey: key || undefined,
        fetch: localProxyFetch,
      })(resolvedModelId);
      break;
    }
    case "lmstudio": {
      const { createOpenAICompatible } =
        await import("@ai-sdk/openai-compatible");
      built = createOpenAICompatible({
        name: "lmstudio",
        baseURL: lmstudioURL,
        fetch: localProxyFetch,
      })(resolvedModelId);
      break;
    }
    case "chatgpt": {
      // OAuth-based provider — get fresh access token, route through proxy.
      const { getValidOAuthCredentials } = await import("./oauth-storage");

      const credentials = await getValidOAuthCredentials();
      if (!credentials) {
        throw new Error(
          "ChatGPT session expired. Open Settings → Models to log in again.",
        );
      }
      const accessToken = credentials.access;
      const accountId = credentials.accountId;

      // The Codex API at chatgpt.com/backend-api/codex/responses requires:
      // 1. `instructions` for the system prompt (NOT `input` with role:developer)
      // 2. `store: false`
      // 3. Specific headers: OpenAI-Beta, chatgpt-account-id, originator
      //
      // @ai-sdk/openai's Responses model puts system messages into the `input`
      // array as role:developer, which the Codex API rejects with
      // "Instructions are required". We intercept the fetch to rewrite the body.
      const { createOpenAI } = await import("@ai-sdk/openai");

      // Map Terax model IDs to Codex API model IDs.
      const CODEX_MODEL_MAP: Record<string, string> = {
        "chatgpt-codex": "gpt-5.5",
        "chatgpt-codex-mini": "gpt-5.3-codex",
      };
      const apiModelId = CODEX_MODEL_MAP[resolvedModelId] ?? resolvedModelId;

      built = createOpenAI({
        baseURL: "https://chatgpt.com/backend-api/codex",
        apiKey: accessToken,
        headers: {
          ...(accountId ? { "chatgpt-account-id": accountId } : {}),
          "originator": "terax",
          "OpenAI-Beta": "responses=experimental",
          "accept": "text/event-stream",
        },
        fetch: createCodexFetch(),
      })(apiModelId);

      // Do NOT cache — access tokens rotate frequently (hourly).
      return built;
    }
    default: {
      const _exhaustive: never = provider;
      throw new Error(`Unsupported provider: ${_exhaustive as ProviderId}`);
    }
  }
  cacheModel(cacheKey, built);
  return built;
}

function buildModel(
  modelId: ModelId,
  keys: ProviderKeys,
  lmstudioBaseURL?: string,
  lmstudioModelId?: string,
  openaiCompatibleBaseURL?: string,
  openaiCompatibleModelId?: string,
): Promise<LanguageModel> {
  const m = getModel(modelId);
  let resolvedId: string = m.id;
  if (m.id === "lmstudio-local") {
    if (!lmstudioModelId?.trim()) {
      throw new Error(
        "LM Studio: no model id set. Open Settings → Models and enter the model id loaded in LM Studio.",
      );
    }
    resolvedId = lmstudioModelId.trim();
  } else if (m.id === "openai-compatible-custom") {
    if (!openaiCompatibleModelId?.trim()) {
      throw new Error(
        "OpenAI-compatible: no model id set. Open Settings → Models.",
      );
    }
    resolvedId = openaiCompatibleModelId.trim();
  }
  return buildLanguageModel(m.provider, keys, resolvedId, {
    lmstudioBaseURL,
    openaiCompatibleBaseURL,
  });
}

const PLAN_MODE_PROMPT = `## PLAN MODE — ACTIVE
Mutating tools (write_file, edit, multi_edit, create_directory) will queue their changes for the user to review as a single diff. Do NOT execute bash_run or bash_background while plan mode is active — restrict yourself to reads (read_file, grep, glob, list_directory) and the queued mutations. After queueing the full set of edits, stop and return a brief summary; do not continue acting until the user has accepted/rejected.`;

const CHATGPT_CODEX_PROMPT = `## CHATGPT SUBSCRIPTION MODE
You are running inside Terax, not Codex CLI. Use only the Terax tools listed above; do not assume Codex CLI tools, sandbox commands, patch helpers, or hidden filesystem APIs exist. For edits, use read_file first, then edit/multi_edit/write_file as appropriate.`;

function buildStableSystem(
  modelId: ModelId,
  persona: { name: string; instructions: string } | null,
  customInstructions: string | undefined,
  projectMemory: string | null,
): string {
  const base = selectSystemPrompt(getModel(modelId).id);
  const personaBlock = persona?.instructions.trim()
    ? `\n\n## ACTIVE AGENT — ${persona.name}\n${persona.instructions.trim()}`
    : "";
  const customBlock = customInstructions?.trim()
    ? `\n\n## USER CUSTOM INSTRUCTIONS — follow unless they conflict with safety rules above\n${customInstructions.trim()}`
    : "";
  const memoryBlock =
    projectMemory && projectMemory.trim().length > 0
      ? `\n\n## PROJECT — TERAX.md\n${projectMemory.trim()}`
      : "";
  const chatgptBlock = getModel(modelId).provider === "chatgpt" ? `\n\n${CHATGPT_CODEX_PROMPT}` : "";
  return `${base}${chatgptBlock}${memoryBlock}${personaBlock}${customBlock}`;
}

// OpenAI / Gemini / DeepSeek apply prefix caching automatically; only
// Anthropic needs explicit breakpoints. Mark the stable system prefix and
// the rotating conversation tail.
function applyCacheBreakpoints(
  messages: ModelMessage[],
  provider: ProviderId,
): ModelMessage[] {
  if (provider !== "anthropic" || messages.length === 0) return messages;
  const marker = {
    anthropic: { cacheControl: { type: "ephemeral" as const } },
  };
  const withMarker = (m: ModelMessage): ModelMessage => ({
    ...m,
    providerOptions: { ...(m.providerOptions ?? {}), ...marker },
  });
  const out = messages.slice();
  out[0] = withMarker(out[0]);
  const lastIdx = out.length - 1;
  if (lastIdx > 0) out[lastIdx] = withMarker(out[lastIdx]);
  return out;
}

export type AgentUsage = {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
};

export type AgentUsageDelta = AgentUsage & {
  lastInputTokens: number;
  lastCachedTokens: number;
};

const EMPTY_USAGE: AgentUsage = {
  inputTokens: 0,
  outputTokens: 0,
  cachedInputTokens: 0,
};

export type RunAgentOptions = {
  keys: ProviderKeys;
  modelId?: ModelId;
  customInstructions?: string;
  agentPersona?: { name: string; instructions: string } | null;
  toolContext: ToolContext;
  onStep?: (step: string | null) => void;
  onUsage?: (delta: AgentUsageDelta) => void;
  onCompact?: (info: { droppedCount: number }) => void;
  onFinishMeta?: (info: { hitStepCap: boolean; finishReason: string }) => void;
  lmstudioBaseURL?: string;
  lmstudioModelId?: string;
  openaiCompatibleBaseURL?: string;
  openaiCompatibleModelId?: string;
  planMode?: boolean;
  projectMemory?: string | null;
  uiMessages: UIMessage[];
  abortSignal?: AbortSignal;
};

export async function runAgentStream(opts: RunAgentOptions) {
  const modelId = opts.modelId ?? DEFAULT_MODEL_ID;
  const model = await buildModel(
    modelId,
    opts.keys,
    opts.lmstudioBaseURL,
    opts.lmstudioModelId,
    opts.openaiCompatibleBaseURL,
    opts.openaiCompatibleModelId,
  );
  const provider = getModel(modelId).provider;

  const stableSystem = buildStableSystem(
    modelId,
    opts.agentPersona ?? null,
    opts.customInstructions,
    opts.projectMemory ?? null,
  );

  const history = await convertToModelMessages(opts.uiMessages);
  const compact = compactModelMessagesDetailed(
    history,
    getModelContextLimit(getModel(modelId).id),
  );
  const compactedHistory = compact.messages;
  if (compact.compacted) {
    opts.onCompact?.({ droppedCount: compact.droppedCount });
  }

  const messages: ModelMessage[] = [{ role: "system", content: stableSystem }];
  if (opts.planMode) {
    messages.push({ role: "system", content: PLAN_MODE_PROMPT });
  }
  messages.push(...compactedHistory);

  const finalMessages = applyCacheBreakpoints(messages, provider);

  const isChatGPT = provider === "chatgpt";

  let stepsSeen = 0;
  return streamText({
    model,
    messages: finalMessages,
    tools: buildTools(opts.toolContext),
    stopWhen: stepCountIs(MAX_AGENT_STEPS),
    abortSignal: opts.abortSignal,
    ...(isChatGPT
      ? { providerOptions: { openai: { store: false } } }
      : undefined),
    onStepFinish: (step) => {
      stepsSeen++;
      if (opts.onStep) {
        const last = step.toolCalls?.[step.toolCalls.length - 1];
        if (last) {
          const label = TOOL_LABELS[last.toolName];
          opts.onStep(
            label
              ? label((last.input ?? {}) as Record<string, unknown>)
              : `Calling ${last.toolName}`,
          );
        } else if (step.text) {
          opts.onStep("Writing");
        }
      }
      if (opts.onUsage && step.usage) {
        const u = step.usage;
        const stepInput = u.inputTokens ?? 0;
        const stepCached = u.inputTokenDetails?.cacheReadTokens ?? 0;
        opts.onUsage({
          inputTokens: stepInput,
          outputTokens: u.outputTokens ?? 0,
          cachedInputTokens: stepCached,
          lastInputTokens: stepInput,
          lastCachedTokens: stepCached,
        });
      }
    },
    onFinish: (result) => {
      opts.onStep?.(null);
      const finishReason =
        (result as { finishReason?: string } | undefined)?.finishReason ?? "";
      opts.onFinishMeta?.({
        hitStepCap: stepsSeen >= MAX_AGENT_STEPS,
        finishReason,
      });
    },
  });
}

export { EMPTY_USAGE };
