import express, { type Request as ExpressRequest, type Response as ExpressResponse } from "express";
import { createRawQl, MemoryAdapter } from "raw_lib";
import { createAuth } from "raw_lib/auth";
import { createRawly, headerValue, rawlyHandler } from "raw_lib/rawly";
import { v } from "raw_lib/val";

type Order = {
  id: string;
  userId: string;
  item: string;
  quantity: number;
  status: "open" | "paid";
};

const db = createRawQl({
  adapter: new MemoryAdapter(),
  entities: { users: {}, sessions: {}, otps: {}, orders: {} },
});

const auth = createAuth({
  db,
  secret: process.env.AUTH_SECRET ?? "dev-only-secret-change-me",
  accessTtl: "15m",
  refreshTtl: "30d",
  fingerprint: { policy: "strict" },
});

const orchestrator = createRawly({
  db,
  auth,
  handlers: {
    "User:register": {
      kind: "write",
      input: v.object({
        email: v.string().email(),
        password: v.string().min(8),
      }),
      handler: async ({ auth: service, request }, input: { email: string; password: string }) => {
        if (!service) throw new Error("auth is not configured");
        const result = await service.register({
          email: input.email,
          password: input.password,
          device: {
            deviceId: headerValue(request, "x-device-id") ?? "rawly-express",
            userAgent: headerValue(request, "user-agent"),
            ip: request?.ip,
          },
        });
        if (!result.ok) throw result.error;
        return result.data;
      },
    },

    "Auth:login": {
      kind: "write",
      input: v.object({
        email: v.string().email(),
        password: v.string(),
      }),
      handler: async ({ auth: service, request }, input: { email: string; password: string }) => {
        if (!service) throw new Error("auth is not configured");
        const result = await service.login.password({
          identifier: input.email,
          password: input.password,
          device: { deviceId: headerValue(request, "x-device-id") ?? "rawly-express" },
        });
        if (!result.ok) throw result.error;
        return result.data;
      },
    },

    "User:me": {
      kind: "read",
      handler: ({ user, session }) => {
        if (!user) throw new Error("Sign in to continue");
        return { user, session };
      },
    },

    "Orders:list": {
      kind: "read",
      handler: async ({ db: database, user }) => {
        if (!user) throw new Error("Sign in to continue");
        const result = await database
          .entity<Order>("orders")
          .list({ where: { userId: user.id }, sort: { id: "asc" } });
        if (!result.ok) throw result.error;
        return result.data;
      },
    },

    "Orders:create": {
      kind: "write",
      input: v.object({
        item: v.string().min(1),
        quantity: v.number().int().min(1).max(99),
      }),
      handler: async ({ db: database, user }, input: { item: string; quantity: number }) => {
        if (!user) throw new Error("Sign in to continue");
        const result = await database.entity<Order>("orders").create({
          data: { userId: user.id, item: input.item, quantity: input.quantity, status: "open" },
        });
        if (!result.ok) throw result.error;
        return result.data;
      },
    },
  },
});

const handleRawly = rawlyHandler({ rawly: orchestrator });

const app = express();
app.post("/rawly", express.raw({ type: "application/json", limit: "1mb" }), async (req, res) => {
  await bridge(req, res, handleRawly);
});

/**
 * Express requests are not Web `Request` objects. The Rawly handler is
 * Web-standard so it also runs in Next.js, Hono, Bun, Deno, and Workers; this
 * bridge is the only Express-specific code.
 */
async function bridge(
  request: ExpressRequest,
  response: ExpressResponse,
  handler: (request: globalThis.Request) => Promise<globalThis.Response>,
): Promise<void> {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (typeof value === "string") headers.set(name, value);
  }

  const body = Buffer.isBuffer(request.body) && request.body.length > 0 ? request.body : undefined;
  const webRequest = new globalThis.Request(`http://localhost:${process.env.PORT ?? 3000}/rawly`, {
    method: "POST",
    headers,
    body,
  });
  const webResponse = await handler(webRequest);

  response.status(webResponse.status);
  webResponse.headers.forEach((value, name) => {
    response.setHeader(name, value);
  });
  response.end(await webResponse.text());
}

const port = Number(process.env.PORT ?? 3000);
app.listen(port, () => {
  console.log(`Rawly example listening on http://localhost:${port}/rawly`);
  console.log(`
curl -X POST http://localhost:${port}/rawly \\
  -H 'content-type: application/json' \\
  -d '{"intents":[{"kind":"write","target":"User:register","input":{"email":"ada@acme.com","password":"correct horse"}}]}'
`);
});
