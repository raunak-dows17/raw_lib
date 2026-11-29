import { RawLibError } from "../core/errors";
import { bearerToken, cookieValue } from "./context";
import type { Rawly } from "./engine";
import type { Intent, RawlyContext, RawlyRequest } from "./types";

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
  /** Called after context resolution, for example to set refreshed cookies. */
  onContext?: (context: RawlyContext, request: Request) => void | Promise<void>;
};

/**
 * A Web-standard `POST` handler. It works in Next.js route handlers, Bun, Deno,
 * Cloudflare Workers, and anywhere else that speaks `Request`/`Response`.
 */
export function rawlyHandler(options: RawlyHttpOptions): (request: Request) => Promise<Response> {
  const accessCookie = options.accessCookie ?? "rawly_at";
  const refreshCookie = options.refreshCookie ?? "rawly_rt";

  return async (request: Request): Promise<Response> => {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204 });
    }

    if (request.method !== "POST") {
      return json(
        {
          error: { code: "VALIDATION_FAILED", message: "Rawly expects a POST request" },
        },
        405,
      );
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return json(
        { error: { code: "VALIDATION_FAILED", message: "Request body must be JSON" } },
        400,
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
      return json(snapshot, 200);
    } catch (error) {
      const normalized =
        error instanceof RawLibError ? error : new RawLibError("INTERNAL_ERROR", String(error));
      return json({ error: normalized.toJSON() }, statusFor(normalized.code));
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

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function statusFor(code: RawLibError["code"]): number {
  switch (code) {
    case "UNAUTHORIZED":
      return 401;
    case "FORBIDDEN":
      return 403;
    case "VALIDATION_FAILED":
    case "UNKNOWN_INTENT":
      return 400;
    case "TIMEOUT":
      return 504;
    default:
      return 500;
  }
}
