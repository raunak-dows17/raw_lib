# raw_lib v2

Modular, adapter-driven query, validation, and authentication toolkit for Node.js.

> Status: **2.2.4** — core, Mongo, SQL, validation, auth, OTP, the policy-enforced
> `raw_lib/agent` data agent, and the `raw_lib/rawly` intent layer are complete.

See [`MIGRATION.md`](MIGRATION.md) if you are upgrading from 1.x, [`CHANGELOG.md`](CHANGELOG.md)
for the release notes, and [`examples`](examples) for Express, Fastify, Hono, MCP, the agent
console, and the Rawly API.

## What it is

`raw_lib` gives you one typed protocol for data access and builds the rest of a backend on top:

- **RawQL** — typed queries (`list`, `get`, `create`, `update`, `delete`, `count`, `aggregate`)
  over swappable adapters.
- **RawVal** — operation-level validation plugged into RawQL.
- **RawAuth** — password/OTP auth, device sessions, and access/refresh tokens built on RawQL.

Core has no runtime dependencies. Database drivers, validators, and OTP providers are
optional integrations behind subpath imports.

## Quick start

```ts
import { createRawQl, MemoryAdapter } from "raw_lib";

const db = createRawQl({
  adapter: new MemoryAdapter({
    seed: {
      users: [
        { id: "u_1", name: "Ada", role: "admin", age: 36 },
        { id: "u_2", name: "Linus", role: "member", age: 54 },
      ],
    },
  }),
});

const result = await db.execute({
  op: "list",
  entity: "users",
  where: { role: "admin", age: { gte: 18 } },
  sort: { age: "desc" },
  page: { limit: 20 },
});

if (result.ok) {
  console.log(result.data);
}
```

Typed entity helpers use the same protocol:

```ts
const users = db.entity<{
  id: string;
  name: string;
  role: string;
  age: number;
}>("users");

const page = await users.list({
  where: { role: "admin" },
  page: { limit: 10 },
});
const one = await users.get({ id: "u_1" });
```

## MongoDB

The Mongo adapter lives behind `raw_lib/mongo` and uses the native driver. Install `mongodb`
as a peer dependency:

```bash
npm install mongodb
```

```ts
import { createRawQl } from "raw_lib";
import { mongo } from "raw_lib/mongo";

const db = createRawQl({
  adapter: mongo({
    uri: process.env.MONGO_URL!,
    dbName: "app",
  }),
  entities: {
    users: { collection: "users" },
  },
});

const users = db.entity<{ id: string; email: string }>("users");
const result = await users.list({
  where: { email: { endsWith: "@acme.com" } },
});
```

With the default `idField: "id"`, the adapter maps `id` to Mongo's `_id` and exposes
ObjectIds as strings, so the same entity code works against the memory adapter. Use
`idField: "_id"` to work with raw Mongo documents, or a custom `idField` for your own key.
Connections are opened lazily; call `db.close()` to release them.

## SQL databases

`raw_lib/sqlite` and `raw_lib/postgres` store each row as `id` plus a JSON `doc` column
(`JSONB` on Postgres). Queries use the same `where` / `sort` / `page` / `select` / `pipeline`
language as every other adapter — switching a database is a one-line change.

```ts
import { createRawQl } from "raw_lib";
import { sqlite } from "raw_lib/sqlite";

const db = createRawQl({
  adapter: sqlite({ filename: "./data.db" }),
  entities: {
    users: { collection: "users" },
  },
});

const users = db.entity<{ id: string; email: string }>("users");
const page = await users.list({ where: { email: { endsWith: "@acme.com" } } });
```

SQLite uses the built-in `node:sqlite` driver, so there is no native dependency. It requires
Node 22.5+; omit `filename` for an in-memory database.

Postgres uses the `pg` driver:

```bash
npm install pg
```

```ts
import { postgres } from "raw_lib/postgres";

const db = createRawQl({
  adapter: postgres({
    connectionString: process.env.DATABASE_URL,
    schema: "app",
  }),
});
```

Filters, sorting, and pagination are compiled to SQL and pushed down to the database. Selection
and pipeline stages run through the same runtime as the memory adapter, so behaviour is identical
across adapters. `get` orders by id when no sort is given, so it is deterministic. Tables are
created lazily on first use; set `autoCreate: false` when migrations own the schema. Postgres also
creates a GIN index on the document column.

Updates are shallow merges: top-level keys in `data` replace existing values, `undefined` values
are skipped, and the id field is never changed. Duplicate ids surface as `CONFLICT`. Both adapters
accept an existing `DatabaseSync` or `Pool` for tests and connection sharing.

> **Dates:** SQL rows are JSON, so `Date` values are stored as ISO strings and come back as
> strings. The memory adapter and MongoDB preserve `Date` instances. Normalize dates at the
> boundary when you need identical types across adapters.

## Validation

`raw_lib/val` plugs any [Standard Schema](https://standardschema.dev) implementation — zod,
valibot, arktype — into the query engine, and ships a small zero-dependency builder:

```ts
import { rawval, v } from "raw_lib/val";

const db = createRawQl({
  adapter,
  validate: rawval({
    users: {
      create: v.object({
        email: v.string().email(),
        age: v.number().int().min(18),
        role: v.string().default("member"),
      }),
      update: v.object({ name: v.string(), age: v.number().int().min(18) }).partial(),
    },
  }),
});
```

Or reuse an existing schema library:

```ts
import { z } from "zod";

const db = createRawQl({
  adapter,
  validate: rawval({
    users: { create: z.object({ email: z.string().email() }) },
  }),
});
```

`create`/`update` validate `data`; reads validate the query; `aggregate` validates the
pipeline. Parsed output replaces `data` before it reaches the adapter. Failures return
`VALIDATION_FAILED` with `{ path, message, code }` details.

## Authentication

`raw_lib/auth` builds password auth, device-bound sessions, and access/refresh tokens on top of
RawQL, so users and sessions live in whichever adapter you already use:

```ts
import { createRawQl } from "raw_lib";
import { createAuth } from "raw_lib/auth";

const db = createRawQl({
  adapter,
  entities: {
    users: { collection: "users" },
    sessions: { collection: "sessions" },
    otps: { collection: "otps" },
  },
});

const auth = createAuth({
  db,
  secret: process.env.AUTH_SECRET!, // at least 16 bytes
  accessTtl: "15m",
  refreshTtl: "30d",
  fingerprint: { policy: "strict" },
});

const device = {
  deviceId: "install-id",
  userAgent: request.headers["user-agent"],
};

const registered = await auth.register({ email, password, device });
if (!registered.ok) throw new Error(registered.error.message);

const { accessToken, refreshToken } = registered.data;
const session = await auth.verify({ accessToken, device });
const rotated = await auth.refresh({ refreshToken, device });
await auth.logout({ refreshToken });
```

- Access tokens are HS256 JWTs signed with Web Crypto, so the token layer is edge-safe and
  dependency-free.
- Refresh tokens are opaque 32-byte values stored only as SHA-256 hashes and rotated on every
  use. Reusing a rotated token revokes the whole session family.
- Sessions bind to a hashed device fingerprint. `strict` (default) requires the bound device;
  `loose` accepts a matching device ID or user agent; `off` is an explicit opt-out. Missing
  fingerprints never fail open once a session is bound.
- Passwords use `scrypt` (N=2^15) through `node:crypto`, with a PBKDF2 Web Crypto fallback and a
  pluggable `PasswordHasher` for bcrypt or argon2.
- `auth.sessions.list`, `auth.sessions.revoke`, `auth.logoutAll`, and hooks such as
  `onLoginFailed` and `onSessionRevoked` cover session administration and auditing.
- Registration and refresh rotation are atomic within a process. Across processes and instances,
  add a **unique index** on `users.email`, `users.username`, and `users.phone` (whichever you use)
  so concurrent registration maps to `CONFLICT` instead of creating duplicates.
- Session administration methods act on the IDs you pass. They do not check that the caller owns
  the session; enforce that in your route or handler before calling `revoke`/`logoutAll`.

### OTP login

```ts
import { createAuth, otpRouter, sendgrid, twilio } from "raw_lib/auth";

const auth = createAuth({
  db,
  secret: process.env.AUTH_SECRET!,
  otp: {
    ttl: "5m",
    maxAttempts: 5,
    provider: otpRouter({
      sms: twilio({
        accountSid: process.env.TWILIO_SID!,
        authToken: process.env.TWILIO_TOKEN!,
        from: process.env.TWILIO_FROM!,
      }),
      email: sendgrid({
        apiKey: process.env.SENDGRID_KEY!,
        from: "noreply@acme.com",
      }),
    }),
  },
});

const requested = await auth.login.otp.request({ contact: "ada@acme.com" });
if (!requested.ok) throw new Error(requested.error.message);

const login = await auth.login.otp.verify({
  otpId: requested.data.otpId,
  code: submittedCode,
  device,
});
```

Codes are numeric, generated with Web Crypto, stored as salted HMAC-SHA256 digests, and
consumed exactly once. Requests are throttled per contact, attempts are capped, and unknown
contacts receive the same response shape without a message being sent. Both providers use
`fetch`, so they work on Node 18+, edge runtimes, and with injected test doubles.

## Agent

`raw_lib/agent` is a policy-enforced natural-language interface to the same typed data layer.
The model emits a `Query`, never SQL or a Mongo pipeline; the runtime validates and guards it
before anything executes.

```ts
import { createRawQl } from "raw_lib";
import { createDataAgent, openai } from "raw_lib/agent";

const agent = createDataAgent({
  db,
  entities: {
    users: {
      description: "Customer accounts",
      fields: {
        id: { type: "string" },
        email: { type: "string" },
        plan: { type: "string", values: ["free", "pro", "enterprise"] },
        tenantId: { type: "string" },
      },
    },
    orders: {
      fields: {
        id: { type: "string" },
        userId: { type: "string" },
        total: { type: "number" },
      },
    },
  },
  policy: {
    allowOps: ["list", "count", "aggregate"],
    tenantScope: (context) => ({ tenantId: context.tenant }),
    redactFields: { users: ["email"] },
    maxLimit: 50,
  },
  model: openai({ apiKey: process.env.OPENAI_API_KEY!, model: "gpt-4.1-mini" }),
});

const result = await agent.run("Which plan has the most churned accounts?", {
  tenant: "t1",
  actor: "ops",
});

if (result.ok) {
  result.data.answer; // model summary
  result.data.query; // the exact guarded query
  result.data.data; // redacted rows
  result.data.citations; // entities, counts, ids
  result.data.audit; // policy decisions and usage
}
```

Guardrails are enforced in code, not in the prompt:

- Read-only by default (`list`, `get`, `count`, `aggregate`); writes need an explicit
  `allowOps` entry **and** an `approve` callback.
- Entity allowlists, field deny lists, and PII redaction.
- Server-side `tenantScope` injected into every filter and aggregation **and into `$lookup`
  pipelines**. A configured scope that resolves to an empty value rejects the request instead of
  falling back to unscoped reads.
- Redacted fields cannot be used in `where`, `sort`, `$match`, `$group`, or `$sort`, so a filter
  cannot confirm a value the policy hides.
- Page, row, pipeline-stage, tool-call, token, and timeout budgets.
- Typed AST only: unknown operators, stages, and raw regex are rejected.
- Audit records stored through RawQL itself, with PII scrubbed from stored queries. Audit write
  failures and auth hooks are intentionally best-effort and never change the user-visible result;
  monitor your audit store separately if it must be durable.

`mockModel` makes the entire loop deterministic in tests and CI. `openai`, `anthropic`, and
`ollama` adapters use native tool calling over `fetch`, so there are no model SDK dependencies.

The eval harness measures execution accuracy, schema validity, unsafe-query rate, repair rate,
latency, and token cost:

```ts
import { runEval } from "raw_lib/agent";

const report = await runEval({ agent, dataset });
console.log(report.metrics);
```

See [`examples/agent-console`](examples/agent-console) for a zero-key terminal demo,
[`examples/agent-eval`](examples/agent-eval) for the eval runner and golden/adversarial
datasets, and [`examples/mcp-server`](examples/mcp-server) for the read-only MCP server.

## Rawly

`raw_lib/rawly` is an intent layer above RawQL, RawAuth, and the data agent. Clients send
declarative intents (`Resource:operation`) instead of calling one endpoint per screen; the server
resolves each target through a registered handler and returns one snapshot.

```ts
import { createRawly } from "raw_lib/rawly";
import { v } from "raw_lib/val";

const rawly = createRawly({
  db,
  auth,
  handlers: {
    "User:me": ({ user }) => {
      if (!user) throw new Error("Sign in to continue");
      return user;
    },

    "Orders:list": async ({ db, user }) => {
      const result = await db.entity("orders").list({ where: { userId: user!.id } });
      if (!result.ok) throw result.error;
      return result.data;
    },

    "Orders:create": {
      kind: "write",
      input: v.object({ item: v.string(), quantity: v.number().int().min(1) }),
      handler: async ({ db, user }, input) => {
        const result = await db.entity("orders").create({
          data: { ...input, userId: user!.id, status: "open" },
        });
        if (!result.ok) throw result.error;
        return result.data;
      },
    },
  },
  authorize: (intent, context) =>
    intent.target !== "Admin:stats" || !!context.user?.roles?.includes("admin"),
});
```

Clients submit a batch and receive a snapshot:

```ts
const snapshot = await rawly.run(
  [
    { kind: "read", target: "User:me", key: "me" },
    { kind: "read", target: "Orders:list", key: "orders" },
  ],
  { accessToken },
);

// {
//   results: {
//     me: { ok: true, data: {...} },
//     orders: { ok: true, data: [...] },
//   },
//   meta: { tookMs: 4, executed: 2, deduped: 0 }
// }
```

- Identical intents in one snapshot share a single handler execution.
- A failing intent never fails the rest of the snapshot; each result is `{ ok, data | error }`.
- Handlers declare `kind` (`read`, `write`, `action`, `stream`) and may validate `input` with any
  Standard Schema.
- `authorize` runs before the handler. Rawly resolves sessions through RawAuth, including
  refresh-token exchange, and exposes `user`, `session`, `request`, `services`, and an abort
  `signal`.
- Per-intent timeouts default to 10 seconds; batches are capped at 32 intents.

### HTTP transport

`rawlyHandler` is a Web-standard `POST` handler, so it runs in Next.js route handlers, Hono, Bun,
Deno, and Workers:

```ts
import { rawlyHandler } from "raw_lib/rawly";

export const POST = rawlyHandler({ rawly, required: true });
```

It reads a bearer token or `rawly_at` cookie, falls back to the `rawly_rt` refresh cookie, and
writes rotated access/refresh tokens back as `HttpOnly`, `Secure`, `SameSite=Lax` cookies (opt out
with `persistTokens: false` or tune with `accessCookieOptions` / `refreshCookieOptions`). Auth and
transport failures map to `400`, `401`, `403`, `504`, or `500`.

A snapshot is a batch, so intent failures are returned in the body with HTTP `200` by default.
Set `failOnIntentError: true` to map the first failed intent to `404` (`NOT_FOUND`), `409`
(`CONFLICT`), `403` (`FORBIDDEN`), `429` (`RATE_LIMITED`), and so on. The snapshot body is still
returned either way. Use `onContext` for custom side effects after session resolution.

Bodies are capped at 1 MiB by default (`maxBodyBytes`), and `cors` adds preflight handling plus
origin checking:

```ts
export const POST = rawlyHandler({
  rawly,
  required: true,
  maxBodyBytes: 256 * 1024,
  cors: {
    origins: ["https://app.acme.com"],
    methods: ["POST"],
    headers: ["content-type", "authorization"],
    credentials: true,
    maxAge: 600,
  },
});
```

The typed client posts intents and merges headers:

```ts
import { createRawlyClient } from "raw_lib/rawly";

const client = createRawlyClient<{
  "User:me": { output: { id: string; email: string } };
  "Orders:list": { output: Order[] };
}>({
  url: "/rawly",
  headers: () => ({ authorization: `Bearer ${accessToken}` }),
});

const { results } = await client.query([
  { kind: "read", target: "User:me" },
  { kind: "read", target: "Orders:list" },
]);
```

Rawly is not a database proxy: there is no generic `query` intent. Every target must be declared
in code, and handlers decide which RawQL operations, fields, and authorization rules apply.

See [`examples/rawly-express`](examples/rawly-express) for a runnable Express server.

## Examples

[`examples`](examples) contains the same API — register, login, refresh, logout, `/me`, and a
users list — built with Express, Fastify, and Hono, plus a Rawly intent API. Each runs on the
memory adapter with no external services:

```bash
cd examples/hono
npm install
npm run dev
```

Swap `MemoryAdapter` for `mongo()` from `raw_lib/mongo` to persist data; application code stays
the same.

## Design rules

- Adapters receive a normalized query, never the raw request.
- Unknown operators and unsupported capabilities are typed errors, not silent behavior.
- Writes require a non-empty `where` unless creating.
- Every result is a discriminated union: `{ ok: true, data }` or `{ ok: false, error }`.

## Status

| Module                                | State       |
| ------------------------------------- | ----------- |
| Core engine + memory adapter          | Implemented |
| Mongo adapter                         | Implemented |
| SQLite adapter (`raw_lib/sqlite`)     | Implemented |
| Postgres adapter (`raw_lib/postgres`) | Implemented |
| RawVal                                | Implemented |
| RawAuth                               | Implemented |
| OTP + delivery providers              | Implemented |
| Agentic data layer (`raw_lib/agent`)  | Implemented |
| Intent layer (`raw_lib/rawly`)        | Implemented |
| Redis adapter, RBAC, OAuth            | Post-2.2    |

See [`docs/spec.md`](docs/spec.md) for the protocol and [`docs/adr`](docs/adr) for design decisions.

## Development

```bash
npm install
npm run typecheck
npm test
npm run build
```

The Postgres contract tests use PGlite by default. To run them against a real server as well, set a
connection string; the suite creates and drops its own schema:

```bash
TEST_POSTGRES_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres npm test
```

Requires Node 18+ at runtime. The SQLite adapter requires Node 22.5+ for `node:sqlite`. The
build and test toolchain requires Node 22.12+.

## License

MIT © Raunak Pandey
