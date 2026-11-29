import type { RawlyRequest } from "./types";

export type DeviceInput = {
  deviceId: string;
  userAgent?: string;
  ip?: string;
};

export function headerValue(request: RawlyRequest | undefined, name: string): string | undefined {
  const headers = request?.headers;
  if (!headers) return undefined;

  if (typeof Headers !== "undefined" && headers instanceof Headers) {
    return headers.get(name) ?? undefined;
  }

  const record = headers as Record<string, string | string[] | undefined>;
  const value = record[name] ?? record[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

export function cookieValue(request: RawlyRequest | undefined, name: string): string | undefined {
  const explicit = request?.cookies?.[name];
  if (explicit) return explicit;

  const header = headerValue(request, "cookie");
  if (!header) return undefined;

  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) {
      try {
        return decodeURIComponent(rest.join("="));
      } catch {
        return rest.join("=");
      }
    }
  }

  return undefined;
}

export function bearerToken(request: RawlyRequest | undefined): string | undefined {
  const header = headerValue(request, "authorization");
  if (!header) return undefined;
  if (!header.toLowerCase().startsWith("bearer ")) return undefined;
  return header.slice(7).trim() || undefined;
}

export function deviceFromRequest(request: RawlyRequest | undefined): DeviceInput {
  const userAgent = headerValue(request, "user-agent");
  const ip = request?.ip;

  return {
    deviceId:
      headerValue(request, "x-device-id") ?? cookieValue(request, "rawly_device") ?? "rawly-web",
    ...(userAgent ? { userAgent } : {}),
    ...(ip ? { ip } : {}),
  };
}
