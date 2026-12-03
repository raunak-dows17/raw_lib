import { RawLibError } from "../core/errors";
import { bearerToken, cookieValue } from "./context";
import type { Rawly } from "./engine";
import type { Intent, RawlyContext, RawlyRequest } from "./types";

export type RawlyCookieOptions = {
  path?: string;
  domain?: string;
  /** Defaults to true. Set false only for local HTTP development. */
  secure?: boolean;
  sameSite?: "Strict" | "Lax" | "None";
  /** Lifetime in seconds. Omit for a session cookie. */
  maxAge?: number;
};

export type RawlyCorsOptions = {
  /** Allowed browser origins. `"*"` cannot be combined with `credentials`. */
  origins: string[] | "*";
  methods?: string[];
  headers?: string[];
  credentials?: boolean;
  /** Preflight cache lifetime in seconds. */
  maxAge?: number;
};

export type RawlyHttpOptions = {
  rawly: Rawly;
  /** Override how the access token is read. Defaults to a bearer header or `rawly_at` cookie. */
  accessToken?: (request: Request) => string | undefined | Promise<string | undefined>;
  /** Override how the refresh token is read. Defaults to the `rawly_rt` cookie. */
  refreshToken?: (request: Request) => string | undefined | Promise<string | undefined>;
  accessCookie?: string;
  refreshCookie?: string;
  /** Reject requests with no resolved session. Defaults to false. */
  required?: boolean;
  /** Persist rotated tokens as cookies. Defaults to true. */
  persistTokens?: boolean;
  /**
   * When true, the first failed intent sets the HTTP status (404/409/403/...).
   * Defaults to false: a snapshot is a batch, so intent errors are returned in
   * the body with a 200 status.
   */
  failOnIntentError?: boolean;
  accessCookieOptions?: RawlyCookieOptions;
  refreshCookieOptions?: RawlyCookieOptions;
  /**
   * Maximum JSON body size in bytes. Defaults to 1 MiB. Set `Infinity` to
   * disable the guard.
   */
  maxBodyBytes?: number;
  /**
   * Enable CORS and origin checking. When configured, a request with an
   * `Origin` header that is not listed is rejected with `403`, and `OPTIONS`
   * preflights are answered automatically.
   */
  cors?: RawlyCorsOptions;
  /** Called after context resolution, for example to react to a refreshed session. */
  onContext?: (context: RawlyContext, request: Request) => void | Promise<void>;
};

/**
 * A Web-standard `POST` handler. It works in Next.js route handlers, Bun, Deno,
 * Cloudflare Workers, and anywhere else that speaks `Request`/`Response`.
 */
export function rawlyHandler(options: RawlyHttpOptions): (request: Request) => Promise<Response> {
  const accessCookie = options.accessCookie ?? "rawly_at";
  const refreshCookie = options.refreshCookie ?? "rawly_rt";
  const maxBodyBytes = options.maxBodyBytes ?? 1024 * 1024;

  if (options.cors?.credentials && options.cors.origins === "*") {
    throw new RawLibError(
      "VALIDATION_FAILED",
      "`cors.origins` cannot be `*` when credentials are enabled",
    );
  }

  return async (request: Request): Promise<Response> => {
    const origin = request.headers.get("origin");
    const corsHeaders = corsHeadersFor(options.cors, origin);

    if (options.cors && origin && !originAllowed(options.cors, origin)) {
      return json(
        { error: { code: "FORBIDDEN", message: "Origin is not allowed" } },
        403,
        corsHeaders,
      );
    }

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (request.method !== "POST") {
      return json(
        {
          error: { code: "VALIDATION_FAILED", message: "Rawly expects a POST request" },
        },
        405,
        corsHeaders,
      );
    }

    const declared = Number(request.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > maxBodyBytes) {
      return json(
        { error: { code: "VALIDATION_FAILED", message: "Request body is too large" } },
        413,
        corsHeaders,
      );
    }

    let body: unknown;
    try {
      const text = await request.text();
      if (Number.isFinite(maxBodyBytes) && new TextEncoder().encode(text).length > maxBodyBytes) {
        return json(
          { error: { code: "VALIDATION_FAILED", message: "Request body is too large" } },
          413,
          corsHeaders,
        );
      }
      body = JSON.parse(text);
    } catch {
      return json(
        { error: { code: "VALIDATION_FAILED", message: "Request body must be JSON" } },
        400,
        corsHeaders,
      );
    }

    const intents = (body as { intents?: unknown } | null)?.intents;
    if (!Array.isArray(intents)) {
      return json(
        {
          error: {
            code: "VALIDATION_FAILED",
            message: "Request body must contain an `intents` array",
          },
        },
        400,
        corsHeaders,
      );
    }

    const rawRequest = toRawlyRequest(request);
    const accessToken =
      (await options.accessToken?.(request)) ??
      bearerToken(rawRequest) ??
      cookieValue(rawRequest, accessCookie);
    const refreshToken =
      (await options.refreshToken?.(request)) ?? cookieValue(rawRequest, refreshCookie);

    try {
      const context = await options.rawly.context({
        ...(accessToken ? { accessToken } : {}),
        ...(refreshToken ? { refreshToken } : {}),
        request: rawRequest,
        signal: request.signal,
        ...(options.required ? { required: true } : {}),
      });

      await options.onContext?.(context, request);
      const snapshot = await options.rawly.execute(intents as Intent[], context);

      const headers = new Headers(corsHeaders);
      headers.set("content-type", "application/json");
      if (options.persistTokens !== false && context.tokens) {
        const cookies: string[] = [];

        if (context.tokens.accessToken) {
          cookies.push(
            serializeCookie(
              accessCookie,
              context.tokens.accessToken,
              options.accessCookieOptions ?? {},
            ),
          );
        }
        if (context.tokens.refreshToken) {
          cookies.push(
            serializeCookie(
              refreshCookie,
              context.tokens.refreshToken,
              options.refreshCookieOptions ?? {},
            ),
          );
        }

        for (const cookie of cookies) headers.append("set-cookie", cookie);
      }

      let status = 200;
      if (options.failOnIntentError) {
        const failed = Object.values(snapshot.results).find((result) => !result.ok);
        if (failed && !failed.ok) status = statusFor(failed.error.code);
      }

      return new Response(JSON.stringify(snapshot), { status, headers });
    } catch (error) {
      const normalized =
        error instanceof RawLibError ? error : new RawLibError("INTERNAL_ERROR", String(error));
      return json({ error: normalized.toJSON() }, statusFor(normalized.code), corsHeaders);
    }
  };
}

function toRawlyRequest(request: Request): RawlyRequest {
  const forwarded = request.headers.get("x-forwarded-for");

  return {
    headers: request.headers,
    ...(forwarded ? { ip: forwarded.split(",")[0]?.trim() } : {}),
  };
}

function json(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...headers, "content-type": "application/json" },
  });
}

function originAllowed(cors: RawlyCorsOptions, origin: string): boolean {
  return cors.origins === "*" || cors.origins.includes(origin);
}

function corsHeadersFor(
  cors: RawlyCorsOptions | undefined,
  origin: string | null,
): Record<string, string> {
  if (!cors) return {};

  const headers: Record<string, string> = {
    vary: "Origin",
    "access-control-allow-origin": cors.origins === "*" ? "*" : (origin ?? ""),
  };

  if (cors.credentials) headers["access-control-allow-credentials"] = "true";
  if (cors.methods) headers["access-control-allow-methods"] = cors.methods.join(", ");
  if (cors.headers) headers["access-control-allow-headers"] = cors.headers.join(", ");
  if (cors.maxAge !== undefined) headers["access-control-max-age"] = String(cors.maxAge);

  return headers;
}

function serializeCookie(name: string, value: string, options: RawlyCookieOptions): string {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    `Path=${options.path ?? "/"}`,
    "HttpOnly",
    `SameSite=${options.sameSite ?? "Lax"}`,
  ];

  if (options.secure !== false) parts.push("Secure");
  if (options.domain) parts.push(`Domain=${options.domain}`);
  if (options.maxAge !== undefined) parts.push(`Max-Age=${Math.floor(options.maxAge)}`);

  return parts.join("; ");
}

function statusFor(code: RawLibError["code"]): number {
  switch (code) {
    case "UNAUTHORIZED":
      return 401;
    case "FORBIDDEN":
      return 403;
    case "NOT_FOUND":
      return 404;
    case "CONFLICT":
      return 409;
    case "RATE_LIMITED":
      return 429;
    case "VALIDATION_FAILED":
    case "UNKNOWN_INTENT":
      return 400;
    case "TIMEOUT":
      return 504;
    default:
      return 500;
  }
}
