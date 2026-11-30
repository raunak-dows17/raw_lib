import { describe, expect, it } from "vitest";
import { createAuth } from "../../src/auth";
import { createRawQl, MemoryAdapter } from "../../src/index";
import { createRawly, createRawlyClient, rawlyHandler } from "../../src/rawly";

const SECRET = "rawly-integration-secret-0123456789";

function setup() {
  const db = createRawQl({ adapter: new MemoryAdapter() });
  const auth = createAuth({ db, secret: SECRET });

  const rawly = createRawly({
    db,
    auth,
    handlers: {
      "User:me": ({ user }) => {
        if (!user) throw new Error("not authenticated");
        return { id: user.id, email: user.email, roles: user.roles };
      },
      "User:register": {
        kind: "write",
        handler: async ({ auth: service }, input: { email: string; password: string }) => {
          if (!service) throw new Error("auth is not configured");
          const result = await service.register(input);
          if (!result.ok) throw result.error;
          return result.data;
        },
      },
      "Orders:list": ({ user, db: database }) => {
        if (!user) throw new Error("not authenticated");
        return database
          .entity<{ userId: string }>("orders")
          .list({ where: { userId: user.id } })
          .then((result) => (result.ok ? result.data : []));
      },
    },
  });

  return { db, auth, rawly };
}

describe("rawly with auth", () => {
  it("resolves a session from an access token", async () => {
    const { auth, rawly } = setup();
    const registered = await auth.register({ email: "ada@acme.com", password: "correct horse" });
    if (!registered.ok) throw registered.error;

    const snapshot = await rawly.run([{ kind: "read", target: "User:me" }], {
      accessToken: registered.data.accessToken,
    });

    expect(snapshot.results["User:me"]).toMatchObject({
      ok: true,
      data: { id: registered.data.user.id, email: "ada@acme.com" },
    });
  });

  it("exchanges a refresh token when the access token is missing", async () => {
    const { auth, rawly } = setup();
    const registered = await auth.register({ email: "ada@acme.com", password: "correct horse" });
    if (!registered.ok) throw registered.error;

    const context = await rawly.context({ refreshToken: registered.data.refreshToken });

    expect(context.user?.email).toBe("ada@acme.com");
    expect(context.tokens?.accessToken).toBeTruthy();
    expect(context.tokens?.refreshToken).not.toBe(registered.data.refreshToken);
  });

  it("serves an authenticated snapshot over HTTP", async () => {
    const { auth, rawly } = setup();
    const registered = await auth.register({ email: "ada@acme.com", password: "correct horse" });
    if (!registered.ok) throw registered.error;

    const handler = rawlyHandler({ rawly, required: true });
    const response = await handler(
      new Request("http://localhost/rawly", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${registered.data.accessToken}`,
        },
        body: JSON.stringify({
          intents: [
            { kind: "read", target: "User:me" },
            { kind: "read", target: "Orders:list" },
          ],
        }),
      }),
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      results: Record<string, { ok: boolean; data?: unknown }>;
    };

    expect(body.results["User:me"]).toMatchObject({ ok: true, data: { email: "ada@acme.com" } });
    expect(body.results["Orders:list"]).toEqual({ ok: true, data: [] });
  });

  it("round-trips through the typed client and the HTTP handler", async () => {
    const { auth, rawly } = setup();
    const registered = await auth.register({ email: "ada@acme.com", password: "correct horse" });
    if (!registered.ok) throw registered.error;

    const handler = rawlyHandler({ rawly, required: true });
    const client = createRawlyClient({
      url: "http://localhost/rawly",
      headers: { authorization: `Bearer ${registered.data.accessToken}` },
      fetch: (url, init) => handler(new Request(url, init)),
    });

    const snapshot = await client.query([{ kind: "read", target: "User:me", key: "me" }]);

    expect(snapshot.results.me).toMatchObject({
      ok: true,
      data: { email: "ada@acme.com" },
    });
    expect(snapshot.meta.executed).toBe(1);
  });

  it("registers a user through an intent", async () => {
    const { rawly } = setup();

    const snapshot = await rawly.run([
      {
        kind: "write",
        target: "User:register",
        input: { email: "grace@navy.mil", password: "compiler forever" },
      },
    ]);

    expect(snapshot.results["User:register"]).toMatchObject({
      ok: true,
      data: { user: { email: "grace@navy.mil" } },
    });
  });

  it("sets refreshed cookies from onContext", async () => {
    const { auth, rawly } = setup();
    const registered = await auth.register({ email: "ada@acme.com", password: "correct horse" });
    if (!registered.ok) throw registered.error;

    let cookie: string | undefined;
    const handler = rawlyHandler({
      rawly,
      onContext: (context) => {
        if (context.tokens) cookie = `rawly_at=${context.tokens.accessToken}`;
      },
    });

    const response = await handler(
      new Request("http://localhost/rawly", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: `rawly_rt=${registered.data.refreshToken}`,
        },
        body: JSON.stringify({ intents: [{ kind: "read", target: "User:me" }] }),
      }),
    );

    expect(response.status).toBe(200);
    expect(cookie).toMatch(/^rawly_at=/);
    const body = (await response.json()) as { results: Record<string, { ok: boolean }> };
    expect(body.results["User:me"]?.ok).toBe(true);
  });
});
