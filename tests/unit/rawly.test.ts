import { describe, expect, it, vi } from "vitest";
import { createRawQl, MemoryAdapter, RawLibError } from "../../src/index";
import type { RawlyContext } from "../../src/rawly";
import {
  createRawly,
  createRawlyClient,
  HandlerRegistry,
  parseTarget,
  rawlyHandler,
} from "../../src/rawly";
import { v } from "../../src/val";

function makeDb() {
  return createRawQl({
    adapter: new MemoryAdapter({
      seed: {
        users: [
          { id: "u1", name: "Ada", role: "admin" },
          { id: "u2", name: "Linus", role: "member" },
        ],
      },
    }),
  });
}

describe("rawly registry", () => {
  it("parses resource:operation targets", () => {
    expect(parseTarget("User:me")).toEqual({
      target: "User:me",
      resource: "User",
      operation: "me",
    });
    expect(parseTarget("Orders.list:list")).toMatchObject({ resource: "Orders.list" });
  });

  it("rejects malformed and duplicate targets", () => {
    expect(() => parseTarget("User")).toThrow(RawLibError);
    expect(() => parseTarget(":me")).toThrow(RawLibError);
    expect(() => parseTarget("User:")).toThrow(RawLibError);

    const registry = new HandlerRegistry({ "User:me": () => null });
    expect(() => registry.define("User:me", () => null)).toThrow(/already registered/);
    expect(() => new HandlerRegistry({ "User:me": {} as never })).toThrow(RawLibError);
  });
});

describe("rawly engine", () => {
  it("resolves intents through registered handlers", async () => {
    const db = makeDb();
    const rawly = createRawly({
      db,
      handlers: {
        "User:me": async (context, input: { id: string }) => {
          const result = await context.db.execute({
            op: "get",
            entity: "users",
            where: { id: input.id },
          });
          if (!result.ok) throw new RawLibError(result.error.code, result.error.message);
          return result.data;
        },
        "User:list": ({ db }) => db.entity("users").list(),
      },
    });

    const snapshot = await rawly.run([
      { kind: "read", target: "User:me", input: { id: "u1" }, key: "me" },
      { kind: "read", target: "User:list" },
    ]);

    expect(snapshot.results.me).toMatchObject({ ok: true, data: { name: "Ada" } });
    expect(snapshot.results["User:list"]).toMatchObject({ ok: true });
    expect(snapshot.meta.executed).toBe(2);
    expect(snapshot.meta.deduped).toBe(0);
    expect(snapshot.meta.tookMs).toBeGreaterThanOrEqual(0);
  });

  it("isolates failures and reports unknown intents", async () => {
    const rawly = createRawly({
      db: makeDb(),
      handlers: {
        "User:boom": () => {
          throw new RawLibError("CONFLICT", "nope");
        },
        "User:ok": () => ({ fine: true }),
      },
    });

    const snapshot = await rawly.run([
      { kind: "read", target: "User:boom" },
      { kind: "read", target: "User:ok" },
      { kind: "read", target: "User:missing" },
    ]);

    expect(snapshot.results["User:boom"]).toMatchObject({
      ok: false,
      error: { code: "CONFLICT", message: "nope" },
    });
    expect(snapshot.results["User:ok"]).toEqual({ ok: true, data: { fine: true } });
    expect(snapshot.results["User:missing"]).toMatchObject({
      ok: false,
      error: { code: "UNKNOWN_INTENT" },
    });
  });

  it("enforces declared intent kinds", async () => {
    const rawly = createRawly({
      db: makeDb(),
      handlers: { "User:write": { kind: "write", handler: () => true } },
    });

    const snapshot = await rawly.run([{ kind: "read", target: "User:write" }]);
    expect(snapshot.results["User:write"]).toMatchObject({
      ok: false,
      error: { code: "VALIDATION_FAILED" },
    });
  });

  it("validates input with any Standard Schema", async () => {
    const rawly = createRawly({
      db: makeDb(),
      handlers: {
        "User:create": {
          kind: "write",
          input: v.object({ name: v.string().min(2) }),
          handler: (_context, input: { name: string }) => input.name.toUpperCase(),
        },
      },
    });

    const good = await rawly.run([
      { kind: "write", target: "User:create", input: { name: "ada" } },
    ]);
    const bad = await rawly.run([{ kind: "write", target: "User:create", input: { name: "a" } }]);

    expect(good.results["User:create"]).toEqual({ ok: true, data: "ADA" });
    expect(bad.results["User:create"]).toMatchObject({
      ok: false,
      error: { code: "VALIDATION_FAILED" },
    });
  });

  it("applies authorization before running a handler", async () => {
    const handler = vi.fn(() => "secret");
    const rawly = createRawly({
      db: makeDb(),
      handlers: { "Admin:stats": handler },
      authorize: (_intent, context) => context.user?.roles?.includes("admin") ?? false,
    });

    const anonymous = await rawly.context();
    const admin = await rawly.context({
      user: { id: "u1", roles: ["admin"] } as RawlyContext["user"],
    });

    const denied = await rawly.execute([{ kind: "read", target: "Admin:stats" }], anonymous);
    const allowed = await rawly.execute([{ kind: "read", target: "Admin:stats" }], admin);

    expect(denied.results["Admin:stats"]).toMatchObject({
      ok: false,
      error: { code: "FORBIDDEN" },
    });
    expect(allowed.results["Admin:stats"]).toEqual({ ok: true, data: "secret" });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("dedupes identical intents into one execution", async () => {
    const handler = vi.fn(async () => "value");
    const rawly = createRawly({
      db: makeDb(),
      handlers: { "User:read": handler },
    });

    const snapshot = await rawly.run([
      { kind: "read", target: "User:read", input: { id: 1 }, key: "a" },
      { kind: "read", target: "User:read", input: { id: 1 }, key: "b" },
      { kind: "read", target: "User:read", input: { id: 2 }, key: "c" },
    ]);

    expect(handler).toHaveBeenCalledTimes(2);
    expect(snapshot.meta).toMatchObject({ executed: 2, deduped: 1 });
    expect(snapshot.results).toMatchObject({ a: { ok: true }, b: { ok: true }, c: { ok: true } });
  });

  it("rejects duplicate keys and oversized batches", async () => {
    const rawly = createRawly({
      db: makeDb(),
      handlers: { "User:read": () => true },
    });

    await expect(
      rawly.run([
        { kind: "read", target: "User:read", key: "same" },
        { kind: "read", target: "User:read", key: "same" },
      ]),
    ).rejects.toThrow(/Duplicate intent key/);

    const tiny = createRawly({
      db: makeDb(),
      maxBatch: 1,
      handlers: { "User:read": () => true },
    });

    await expect(
      tiny.run([
        { kind: "read", target: "User:read", key: "a" },
        { kind: "read", target: "User:read", key: "b" },
      ]),
    ).rejects.toThrow(/at most 1 intents/);
  });

  it("times out a slow handler and aborts its signal", async () => {
    let aborted = false;
    const rawly = createRawly({
      db: makeDb(),
      timeoutMs: 20,
      handlers: {
        "User:slow": (context) =>
          new Promise((resolve) => {
            context.signal.addEventListener("abort", () => {
              aborted = true;
            });
            setTimeout(() => resolve("late"), 200);
          }),
      },
    });

    const snapshot = await rawly.run([{ kind: "read", target: "User:slow" }]);

    expect(snapshot.results["User:slow"]).toMatchObject({
      ok: false,
      error: { code: "TIMEOUT" },
    });
    expect(aborted).toBe(true);
  });
});

describe("rawly context", () => {
  it("reads bearer tokens and cookies from a request", async () => {
    const rawly = createRawly({ db: makeDb() });
    const context = await rawly.context({
      request: {
        headers: new Headers({
          authorization: "Bearer abc",
          "x-device-id": "phone",
          cookie: "rawly_rt=refresh-1",
        }),
        ip: "127.0.0.1",
      },
    });

    expect(context.user).toBeUndefined();
    expect(context.request?.ip).toBe("127.0.0.1");
  });

  it("requires a session when asked", async () => {
    const rawly = createRawly({ db: makeDb() });
    await expect(rawly.context({ required: true })).rejects.toThrow(/Sign in/);
  });
});

describe("rawly http handler", () => {
  const rawly = createRawly({
    db: makeDb(),
    handlers: {
      "User:count": async ({ db }) => {
        const result = await db.entity("users").count();
        if (!result.ok) throw new RawLibError(result.error.code, result.error.message);
        return result.data;
      },
    },
  });

  it("serves intents over POST", async () => {
    const handler = rawlyHandler({ rawly });
    const response = await handler(
      new Request("http://localhost/rawly", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ intents: [{ kind: "read", target: "User:count" }] }),
      }),
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as { results: Record<string, unknown> };
    expect(body.results["User:count"]).toEqual({ ok: true, data: 2 });
  });

  it("rejects unsupported methods and malformed bodies", async () => {
    const handler = rawlyHandler({ rawly });

    const method = await handler(new Request("http://localhost/rawly", { method: "GET" }));
    expect(method.status).toBe(405);

    const body = await handler(
      new Request("http://localhost/rawly", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{",
      }),
    );
    expect(body.status).toBe(400);

    const shape = await handler(
      new Request("http://localhost/rawly", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ intents: "nope" }),
      }),
    );
    expect(shape.status).toBe(400);
  });

  it("maps auth failures to 401", async () => {
    const handler = rawlyHandler({ rawly, required: true });
    const response = await handler(
      new Request("http://localhost/rawly", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ intents: [{ kind: "read", target: "User:count" }] }),
      }),
    );

    expect(response.status).toBe(401);
  });
});

describe("rawly client", () => {
  it("posts intents and merges headers", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const client = createRawlyClient({
      url: "/rawly",
      headers: () => ({ authorization: "Bearer token" }),
      fetch: async (url, init) => {
        calls.push({ url, init: init ?? {} });
        return new Response(
          JSON.stringify({
            results: { "User:me": { ok: true, data: { id: "u1" } } },
            meta: { tookMs: 1, executed: 1, deduped: 0 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    const snapshot = await client.query([{ kind: "read", target: "User:me" }]);

    expect(snapshot.results["User:me"]).toEqual({ ok: true, data: { id: "u1" } });
    expect(calls[0]?.url).toBe("/rawly");
    expect(calls[0]?.init.method).toBe("POST");
    expect(new Headers(calls[0]?.init.headers).get("authorization")).toBe("Bearer token");
    expect(calls[0]?.init.body).toBe(
      JSON.stringify({ intents: [{ kind: "read", target: "User:me" }] }),
    );
  });

  it("throws a RawLibError for non-2xx responses", async () => {
    const client = createRawlyClient({
      url: "/rawly",
      fetch: async () =>
        new Response(JSON.stringify({ error: { code: "UNAUTHORIZED" } }), { status: 401 }),
    });

    await expect(client.query([{ kind: "read", target: "User:me" }])).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
  });
});
