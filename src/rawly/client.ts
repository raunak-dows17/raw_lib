import { type ErrorCode, RawLibError } from "../core/errors";
import type { Intent, RawlyRegistry, Snapshot } from "./types";

export type RawlyFetch = (url: string, init?: RequestInit) => Promise<Response>;

export type RawlyClientOptions = {
  url: string;
  fetch?: RawlyFetch;
  headers?:
    | Record<string, string>
    | (() => Record<string, string> | Promise<Record<string, string>>);
  credentials?: RequestCredentials;
  signal?: AbortSignal;
};

export type RawlyClient<R extends RawlyRegistry = RawlyRegistry> = {
  query(intents: Intent[], init?: RequestInit): Promise<Snapshot<R>>;
  execute(intents: Intent[], init?: RequestInit): Promise<Snapshot<R>>;
};

/**
 * Typed browser/client helper for the Rawly HTTP transport.
 *
 * ```ts
 * const client = createRawlyClient<Registry>({ url: "/rawly" });
 * const snapshot = await client.query([
 *   { kind: "read", target: "User:me" },
 *   { kind: "read", target: "Orders:list" },
 * ]);
 * ```
 */
export function createRawlyClient<R extends RawlyRegistry = RawlyRegistry>(
  options: RawlyClientOptions,
): RawlyClient<R> {
  const doFetch = options.fetch ?? globalThis.fetch;

  if (!doFetch) {
    throw new RawLibError("VALIDATION_FAILED", "A fetch implementation is required");
  }

  const query = async (intents: Intent[], init?: RequestInit): Promise<Snapshot<R>> => {
    const headers = new Headers(init?.headers);
    headers.set("content-type", "application/json");

    const extra = typeof options.headers === "function" ? await options.headers() : options.headers;
    for (const [name, value] of Object.entries(extra ?? {})) headers.set(name, value);

    const response = await doFetch(options.url, {
      credentials: options.credentials ?? "include",
      ...init,
      method: "POST",
      headers,
      body: JSON.stringify({ intents }),
      signal: init?.signal ?? options.signal,
    });

    if (!response.ok) {
      let details: unknown;
      try {
        details = await response.json();
      } catch {
        details = undefined;
      }

      const failure = details as { error?: { code?: ErrorCode; message?: string } } | undefined;

      throw new RawLibError(
        failure?.error?.code ?? "ADAPTER_ERROR",
        failure?.error?.message ?? `Rawly request failed with status ${response.status}`,
        details,
      );
    }

    return (await response.json()) as Snapshot<R>;
  };

  return { query, execute: query };
}
