import { Channel, invoke } from "@tauri-apps/api/core";

/** Streaming events emitted by the Rust `ai_http_stream` command. */
type AiStreamEvent =
  | { kind: "headers"; status: number; headers: Record<string, string> }
  | { kind: "chunk"; bytes: number[] }
  | { kind: "end" }
  | { kind: "error"; message: string };

type RequestHeaders = Record<string, string>;

const MAX_PENDING_STREAM_BYTES = 4 * 1024 * 1024;

function headerInitToRecord(
  init: HeadersInit | undefined,
): RequestHeaders | undefined {
  if (!init) return undefined;
  const out: RequestHeaders = {};
  if (init instanceof Headers) {
    init.forEach((value, key) => {
      out[key] = value;
    });
  } else if (Array.isArray(init)) {
    for (const [k, v] of init) out[k] = v;
  } else {
    for (const [k, v] of Object.entries(init)) out[k] = String(v);
  }
  return out;
}

async function bodyToBytes(
  body: BodyInit | null | undefined,
): Promise<number[] | undefined> {
  if (body == null) return undefined;
  if (typeof body === "string") {
    return Array.from(new TextEncoder().encode(body));
  }
  if (body instanceof ArrayBuffer) return Array.from(new Uint8Array(body));
  if (ArrayBuffer.isView(body)) {
    const view = body as ArrayBufferView;
    return Array.from(
      new Uint8Array(view.buffer, view.byteOffset, view.byteLength),
    );
  }
  if (body instanceof Blob)
    return Array.from(new Uint8Array(await body.arrayBuffer()));
  // FormData / URLSearchParams / ReadableStream — uncommon for AI SDK calls.
  const text = await new Response(body as BodyInit).text();
  return Array.from(new TextEncoder().encode(text));
}

export function createProxyFetch(
  opts: { allowPrivateNetwork?: boolean } = {},
): typeof fetch {
  const allowPrivate = opts.allowPrivateNetwork === true;
  return async (input, init) => proxyFetchImpl(input, init, allowPrivate);
}

/** Backwards-compatible default — refuses private networks unless the caller
 *  explicitly opts in via {@link createProxyFetch}. */
export const proxyFetch: typeof fetch = (input, init) =>
  proxyFetchImpl(input, init, false);

async function proxyFetchImpl(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  allowPrivateNetwork: boolean,
): Promise<Response> {
  const url = input instanceof URL ? input.toString() : String(input);
  const method = (init?.method ?? "GET").toUpperCase();
  const headers = headerInitToRecord(init?.headers);
  const body = await bodyToBytes(init?.body);

  const signal = init?.signal;
  if (signal?.aborted) {
    throw makeAbortError();
  }

  const requestId = newProxyRequestId();

  return new Promise<Response>((resolve, reject) => {
    let resolved = false;
    let streamController: ReadableStreamDefaultController<Uint8Array> | null =
      null;
    let cancelled = false;
    let ended = false;
    let pendingBytes = 0;
    const pendingChunks: Uint8Array[] = [];
    const channel = new Channel<AiStreamEvent>();

    const cancelRemote = () => {
      void invoke("ai_http_cancel", { requestId }).catch(() => {});
    };

    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
      channel.onmessage = () => {};
    };

    const failStream = (error: Error | DOMException) => {
      cancelled = true;
      cancelRemote();
      pendingChunks.length = 0;
      pendingBytes = 0;
      cleanup();
      if (!resolved) {
        reject(error);
      } else if (streamController) {
        try {
          streamController.error(error);
        } catch {
          /* already closed */
        }
      }
    };

    const drainQueue = () => {
      if (!streamController || cancelled) return;
      while (
        pendingChunks.length > 0 &&
        (streamController.desiredSize ?? 1) > 0
      ) {
        const chunk = pendingChunks.shift();
        if (!chunk) break;
        pendingBytes -= chunk.byteLength;
        streamController.enqueue(chunk);
      }
      if (ended && pendingChunks.length === 0) {
        cleanup();
        streamController.close();
      }
    };

    const onAbort = () => {
      failStream(makeAbortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    channel.onmessage = (event) => {
      if (cancelled) return;
      switch (event.kind) {
        case "headers": {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              streamController = controller;
              drainQueue();
            },
            cancel() {
              failStream(makeAbortError());
            },
            pull() {
              drainQueue();
            },
          });
          resolved = true;
          resolve(
            new Response(stream, {
              status: event.status,
              headers: new Headers(event.headers),
            }),
          );
          break;
        }
        case "chunk": {
          const chunk = Uint8Array.from(event.bytes);
          pendingChunks.push(chunk);
          pendingBytes += chunk.byteLength;
          if (pendingBytes > MAX_PENDING_STREAM_BYTES) {
            failStream(
              new Error("AI stream buffer exceeded; cancelled slow consumer"),
            );
            return;
          }
          drainQueue();
          break;
        }
        case "end": {
          ended = true;
          drainQueue();
          break;
        }
        case "error": {
          failStream(new Error(event.message));
          break;
        }
      }
    };

    invoke("ai_http_stream", {
      request: {
        url,
        method,
        headers,
        body,
        allowPrivateNetwork,
        requestId,
      },
      onEvent: channel,
    }).catch((e) => {
      if (resolved) return; // headers already arrived; chunk-side error wins
      cleanup();
      reject(e instanceof Error ? e : new Error(String(e)));
    });
  });
}

function newProxyRequestId(): string {
  return typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `terax_${Date.now()}_${Math.random().toString(36).slice(2)}`;
}

function makeAbortError(): DOMException {
  return new DOMException("Request aborted", "AbortError");
}
