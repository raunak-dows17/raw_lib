# raw_lib v2 — Protocol Specification

> Version: 2.0.0-alpha · Status: draft

## 1. Overview

RawQL defines a typed, database-independent query protocol. An engine validates and normalizes
a `Query`, checks adapter capabilities, and hands a `NormalizedQuery` to an adapter. Adapters
translate that query into their driver. RawVal and RawAuth are layers on top of the same engine.

```
caller → RawQL engine → adapter
            │
            ├─ middleware
            ├─ validation (RawVal)
            ├─ normalization + compilation
            └─ capability checks
```

## 2. Operations

| Operation   | Purpose                  | Required input            |
| ----------- | ------------------------ | ------------------------- |
| `list`      | Return a page of rows    | `entity`                  |
| `get`       | Return one row or `null` | `entity`, `where`         |
| `create`    | Insert one or many rows  | `entity`, `data`          |
| `update`    | Patch matching rows      | `entity`, `where`, `data` |
| `delete`    | Remove matching rows     | `entity`, `where`         |
| `count`     | Count matching rows      | `entity`                  |
| `aggregate` | Run a pipeline           | `entity`, `pipeline`      |

## 3. Query shape

```ts
type Query<T> = {
  op: Op;
  entity: string;
  where?: Where<T>;
  data?: Partial<T> | Partial<T>[];
  sort?: Sort;
  select?: (keyof T & string)[];
  page?: { limit?: number; offset?: number };
  pipeline?: PipelineStep[];
};
```

Rules:

- `where` is required and non-empty for `get`, `update`, and `delete`. This prevents accidental
  mass reads or mutations.
- `pipeline` is only valid for `aggregate`; `aggregate` does not accept `where`, `sort`,
  `select`, or `page`. Use pipeline stages instead.
- `page.limit` defaults to 20 and must be a positive integer no greater than the engine's
  `maxLimit` (default 1000).
- `page.offset` defaults to 0 and must be a non-negative integer.

## 4. Filters

### Shorthand

```ts
where: {
  role: "admin",                     // eq
  age: { gte: 18 },                  // operator object
  email: { endsWith: "@acme.com" },  // text operator
  deletedAt: null,                   // isNull
}
```

### Operators

| Group      | Operators                            |
| ---------- | ------------------------------------ |
| Comparison | `eq`, `ne`, `gt`, `gte`, `lt`, `lte` |
| Array      | `in`, `nin`                          |
| Text       | `contains`, `startsWith`, `endsWith` |
| Presence   | `exists`, `isNull`                   |

Text operators are case-insensitive and their input is escaped. Raw regular expressions are
not part of the protocol.

### Logical operators

```ts
where: {
  $and: [{ role: "admin" }, { age: { gte: 18 } }],
  $or: [{ plan: "pro" }, { plan: "team" }],
  $not: { status: "banned" },
}
```

Field names beginning with `$` are reserved.

## 5. Sorting, selection, pagination

```ts
sort: { createdAt: "desc", id: "asc" }
// or
sort: [{ field: "createdAt", direction: "desc" }]
```

- Sort directions are `asc` and `desc`.
- `select` is a list of top-level fields. If omitted, all fields are returned.
- Pagination uses `limit` + `offset`. The result metadata reports `total` when the adapter can
  provide it and `hasMore` when it can be determined.

## 6. Pipeline subset

```ts
type PipelineStep =
  | { $match: Where<any> }
  | { $group: { by: string | Record<string, string>; fields?: Record<string, Agg> } }
  | { $sort: Sort }
  | { $limit: number }
  | { $skip: number }
  | { $project: Record<string, 0 | 1> }
  | {
      $lookup: {
        from: string;
        localField: string;
        foreignField: string;
        as: string;
        pipeline?: PipelineStep[];
      };
    }
  | { $unwind: string | { path: string; preserveNullAndEmptyArrays?: boolean } }
  | { $addFields: Record<string, unknown> }
  | { $count: string };

type Agg = { op: "count" | "sum" | "avg" | "min" | "max"; field?: string };
```

Every stage is capability-gated. An adapter that cannot run a stage returns
`UNSUPPORTED_CAPABILITY` before execution.

## 7. Results

```ts
type Result<T> =
  | { ok: true; data: T; meta?: Meta }
  | { ok: false; error: { code: ErrorCode; message: string; details?: unknown } };
```

- `list` → `T[]`, pagination in `meta.page`.
- `get` → `T | null`.
- `create` → `T` or `T[]` for bulk inserts.
- `update` / `delete` → `{ id: string | null }`; no match returns `NOT_FOUND`.
- `count` → `number`.
- `aggregate` → `T[]`.

## 8. Error codes

`VALIDATION_FAILED`, `NOT_FOUND`, `CONFLICT`, `UNAUTHORIZED`, `FORBIDDEN`, `RATE_LIMITED`,
`UNSUPPORTED_CAPABILITY`, `UNKNOWN_INTENT`, `ADAPTER_ERROR`, `TIMEOUT`, `INTERNAL_ERROR`, plus auth codes:
`INVALID_CREDENTIALS`, `TOKEN_EXPIRED`, `TOKEN_INVALID`, `SESSION_REVOKED`,
`FINGERPRINT_MISMATCH`, `OTP_EXPIRED`, `OTP_INVALID`, `OTP_ATTEMPTS_EXCEEDED`,
`OTP_ALREADY_USED`.

## 9. Adapters

```ts
interface Adapter {
  readonly name: string;
  readonly capabilities: ReadonlySet<Capability>;
  execute<T>(query: NormalizedQuery): Promise<AdapterResult<T>>;
  connect?(): Promise<void>;
  close?(): Promise<void>;
}
```

Adapters must pass the shared contract suite. A new adapter is correct when it passes that suite
plus its driver-specific integration tests.

## 10. Middleware and validation order

1. Structural validation of the query.
2. Middleware runs on the raw query and may mutate it or abort with a `RawLibError`.
3. RawVal validates the final query/data and may replace `data` with parsed output.
4. Normalization compiles filters, sort, pagination, and pipeline.
5. Capability checks.
6. Adapter execution.
7. Result mapping.

`db.execute(query, { validate: false })` skips step 3. It exists for trusted internal
operations such as RawAuth persistence, where a user-supplied request schema must not strip
password hashes or session bookkeeping. Application code should leave validation enabled.

## 11. Memory adapter semantics

- Missing IDs are generated with `crypto.randomUUID()`.
- `update` performs a shallow merge and never changes the ID field.
- Nulls sort last.
- Text matching is case-insensitive.
- `$group` emits `{ _id, ...fields }`.
- `$count` emits `[{ [name]: count }]`.

## 12. Mongo adapter semantics

The Mongo adapter (`raw_lib/mongo`) uses the native `mongodb` driver and connects lazily.

- **ID mapping.** With the default `idField: "id"`, the adapter stores the logical ID in
  Mongo's `_id` and returns `_id` values as `id`. ObjectId values are exposed as hex strings.
  Set `idField: "_id"` to work with raw Mongo documents, or use a custom field for app-owned
  keys. Custom ID fields are generated with `crypto.randomUUID()` when omitted.
- **Updates** use `$set` and never change the ID field.
- **Filters** compile to native operators; `contains`, `startsWith`, and `endsWith` become
  escaped, case-insensitive regular expressions. `$not` becomes `$nor`.
- **Pagination** uses `skip`/`limit`; `page.cursor` and `transactions` are not claimed.
- **Aggregation** supports every neutral pipeline stage. `$group` results keep `_id`; other
  stages expose document IDs as `id` when `idField` is `id`. `$lookup.from` is a collection
  name.
- **Capabilities** include all filter, sort, select, offset-pagination, pipeline, and
  atomic-update features implemented by the adapter.

## 13. SQL adapter semantics

SQLite (`raw_lib/sqlite`) and Postgres (`raw_lib/postgres`) implement the same adapter
interface as the memory and Mongo adapters. Each row is stored as `id` plus a document column:

| Database | Table shape                               | Driver        |
| -------- | ----------------------------------------- | ------------- |
| SQLite   | `id TEXT PRIMARY KEY, doc TEXT NOT NULL`  | `node:sqlite` |
| Postgres | `id TEXT PRIMARY KEY, doc JSONB NOT NULL` | `pg`          |

- **Entity mapping.** `entity.collection` is the table name. Postgres may prefix it with a
  configured schema. Tables are created lazily on first use with `CREATE TABLE IF NOT EXISTS`;
  set `autoCreate: false` when migrations own the schema. Postgres also creates a GIN index on
  the document column.
- **IDs.** With the default `idField: "id"`, the id column mirrors the document id and missing
  ids are generated with `crypto.randomUUID()`. Custom id fields are stored in the document and
  mirrored into the id column. Duplicate ids surface as `CONFLICT`.
- **Filters** are compiled to SQL and pushed down. Comparisons are type-guarded so that a number
  never matches a numeric-looking string and a boolean never matches `0`/`1`. `eq: null` matches
  only an explicit JSON `null`; `exists: false` matches a missing path. Text matching is
  case-insensitive with `%`, `_`, and `\` escaped.
- **Array filters** (`in` / `nin`) match either membership in an array value or a scalar value,
  matching the memory adapter's semantics.
- **Sorting, selection, pagination, and pipelines** run through the shared runtime used by the
  memory adapter rather than being reimplemented per dialect. This keeps null ordering,
  projection, and every pipeline stage identical across adapters.
- **Updates** are shallow merges (`doc || patch` on Postgres, chained `json_set` on SQLite).
  The id field is never changed.
- **Capabilities** match the memory adapter: all filters, sort, select, offset pagination,
  pipeline stages, and atomic update.

SQLite uses Node's built-in `node:sqlite` module and therefore requires Node 22.5+. Postgres
requires the optional `pg` peer dependency.

## 14. RawVal semantics

`raw_lib/val` accepts any Standard Schema v1 implementation and ships a zero-dependency
builder (`v.string`, `v.number`, `v.object`, `v.array`, `v.record`, `v.union`, `v.date`,
`v.literal`, `v.enum`, `v.any`, `v.unknown`).

- Schemas are registered per entity and per operation: `rawval({ users: { create, update } })`.
  Unregistered operations pass through unchanged.
- `create` and `update` validate `data`; `list`, `get`, `delete`, and `count` validate the
  query; `aggregate` validates the pipeline.
- Parsed output replaces `data` for writes, so defaults, coercion, and transforms reach the
  adapter.
- Failures become `VALIDATION_FAILED` with `{ path, message, code }[]` details.
- `v.object` strips unknown keys; `.partial()` makes every field optional; `.extend()` adds
  fields. `.optional()`, `.nullable()`, `.default()`, `.refine()`, and `.transform()` are
  available on every schema.
- `v` schemas expose `~standard.validate`, so they compose with zod, valibot, and arktype
  schemas inside the same configuration.

## 15. RawAuth semantics

`raw_lib/auth` implements password authentication and device-bound sessions over RawQL.

- **Configuration.** `createAuth({ db, secret, entities?, accessTtl?, refreshTtl?, password?,
  fingerprint?, hooks?, clock? })`. `secret` must be at least 16 bytes. Entity names default
  to `users`, `sessions`, and `otps`; point them at your own collections with `entities`.
- **Flows.** `register`, `login.password`, `refresh`, `verify`, `logout`, `logoutAll`,
  `sessions.list`, and `sessions.revoke`. Every flow returns a `Result`; failures use the auth
  error codes from section 8.
- **Access tokens.** Compact HS256 JWTs with `sub`, `sid`, `jti`, `iat`, `exp`, and optional
  `roles`, signed through Web Crypto. Default TTL is 15 minutes.
- **Refresh tokens.** 32 random bytes encoded as base64url. Only the SHA-256 hash is stored on
  the session. Every refresh rotates the token; the previous hashes are retained (default 20)
  so reuse is detectable. Reuse revokes every active session in the token family.
- **Sessions.** Each session records `familyId`, hashed device fingerprint fields, `createdAt`,
  `lastUsedAt`, `expiresAt`, `revokedAt`, `rotation`, and refresh-token expiry. Public session
  objects never include token hashes.
- **Device fingerprinting.** `strict` (default) requires the bound device ID to match, falling
  back to the user agent only when no device ID was bound. `loose` accepts either match. `off`
  disables the check. A session created without a fingerprint is unbound; once bound, missing
  or different devices are rejected. `requireDeviceId` rejects session creation without one.
- **Passwords.** Default `scrypt` with N=2^15, r=8, p=1 and a random salt, using `node:crypto`
  when available and PBKDF2-SHA256 through Web Crypto otherwise. `password.hasher` accepts a
  custom `{ hash, verify }` implementation. Minimum length defaults to 8.
- **Enumeration and timing.** Unknown users and wrong passwords return the same
  `INVALID_CREDENTIALS` error, and unknown users still incur a dummy hash comparison.
- **Hooks.** `onLogin`, `onLoginFailed`, `onSessionRevoked`, and `onRefreshReuse` receive audit
  context. Hook failures are swallowed so they can never change an auth outcome.
- **Limitations.** OTP flows and delivery providers are not implemented yet. The auth layer
  does not create database unique indexes; add them on identifier columns to enforce
  registration uniqueness under concurrency.

## 16. OTP login semantics

- **Configuration.** `otp: { length?, ttl?, maxAttempts?, provider?, rateLimit? }`. Codes are
  4–10 digits (default 6), live for 5 minutes by default, and lock after 5 failed attempts.
  Requests default to 5 per contact per 15 minutes; pass `rateLimit: false` to disable.
- **Request.** `auth.login.otp.request({ contact, purpose?, channel? })` normalizes the contact,
  detects `email` (contains `@`) or `sms`, and returns `{ otpId, expiresAt, channel }`.
  Unknown contacts receive the same response without a message being sent, so the endpoint does
  not reveal whether an account exists.
- **Storage.** OTP records keep an HMAC-SHA256 `contactHash` (never the raw contact), a random
  salt, the salted HMAC-SHA256 `codeHash`, the linked `userId` when known, timestamps, and
  attempt counters. Codes are generated with `crypto.getRandomValues` and rejection sampling.
- **Verification.** `auth.login.otp.verify({ otpId, code, device? })` checks expiry, consumption,
  and attempt limits, compares digests in constant time, consumes the code atomically through a
  conditional update, and then issues a normal session and token pair. Failures use
  `OTP_INVALID`, `OTP_EXPIRED`, `OTP_ATTEMPTS_EXCEEDED`, `OTP_ALREADY_USED`, or `RATE_LIMITED`.
- **Providers.** `OtpProvider.send({ code, contact, channel, purpose })` returns
  `{ ok, providerId?, error? }`. Built-ins: `twilio()` for SMS, `sendgrid()` for email, and
  `otpRouter({ sms, email })` for channel routing. All use `fetch` and accept an injected
  implementation.
- **Hooks.** `onOtpSent` receives `{ otpId, channel, purpose, providerId? }` and `onOtpFailed`
  receives `{ otpId?, channel?, purpose?, reason }`. Hook failures never alter outcomes.
- **Limitations.** OTP login requires an existing user; there is no auto-registration flow.
  Attempt increments are read-modify-write rather than an atomic counter. Expired OTP records
  are not garbage-collected automatically.

## 17. Agent semantics (`raw_lib/agent`)

`raw_lib/agent` is an optional, zero-dependency layer over RawQL. A model produces a typed
`Query`; deterministic code validates, guards, executes, and audits it. The model never receives
database credentials, driver handles, or permission to bypass the policy.

### Tools

`defineAgentTools({ db, policy, entities })` exposes four JSON-schema tools:

| Tool              | Input                  | Behavior                                                         |
| ----------------- | ---------------------- | ---------------------------------------------------------------- |
| `describe_entity` | `{ entity }`           | Fields, relations, allowed operations; hides denied fields       |
| `query`           | `{ query: Query }`     | Guarded RawQL execution, including approved writes               |
| `aggregate`       | `{ entity, pipeline }` | Guarded pipeline execution                                       |
| `explain`         | `{ query }`            | Normalized plan plus required adapter capabilities, no execution |

Tool arguments may be objects or JSON strings. Malformed arguments count as invalid tool calls
and are reported back to the model for repair.

### Policy

`normalizePolicy` applies these defaults:

- `allowOps`: `list`, `get`, `count`, `aggregate` (read-only).
- `allowEntities`: the configured entities, or `"*"` when none are configured.
- `maxLimit` / `maxRows`: 50; `maxPipelineStages`: 6; `timeoutMs`: 5000.
- `requireApproval`: `create`, `update`, `delete`.
- `budget`: 8 tool calls and 20,000 tokens.

Guards reject unknown operations, operators, stages, entities, and fields. Fields marked
`sensitive` in an entity definition are denied. `denyFields` supports dotted prefixes and
cannot overlap `redactFields`. List limits are clamped to `maxLimit`; pipeline depth is counted
including nested `$lookup` pipelines. `$lookup.from` must be an allowed entity.

`tenantScope(context)` is trusted server-side input. It is merged as `{ $and: [tenant, where] }`
for filters and prepended as a `$match` stage for aggregations.

### Loop

`createDataAgent` runs `discover → plan → guard → execute → repair → answer`:

1. The model receives the system prompt, entity summary, history, and tool definitions.
2. Each tool call is executed by the guarded toolkit. Query and aggregate calls are checked by
   the policy, executed through RawQL, row-capped, and redacted before the model sees them.
3. `VALIDATION_FAILED`, `UNSUPPORTED_CAPABILITY`, `NOT_FOUND`, and `TIMEOUT` results may be
   repaired up to `maxRepairs` (default 3). `FORBIDDEN` attempts are never executed.
4. A final text turn produces an answer with citations. If every attempted operation was
   forbidden, the outcome is `refused`; otherwise it is `answered`.
5. A run that exceeds the step, tool-call, or token budget fails with `TIMEOUT` or
   `RATE_LIMITED`.

`agent.enabled = false` is a kill switch. `maxSteps` defaults to 8.

### Redaction and audit

`redactFields` masks matching fields (including dotted paths and joined `$lookup` rows) with
`"[redacted]"` before tool results reach the model or the caller. Audit records store the run id,
actor, tenant, question, proposed and guarded queries, policy decisions, row/time summary, token
usage, model id, and outcome. Values for `email`, `phone`, `password`, tokens, secrets, OTP codes,
email addresses, and phone numbers are scrubbed from audit queries. Audit failures never change
the answer.

### Models

`AgentModel.generate({ system, messages, tools, signal })` returns `{ text?, toolCalls?, usage? }`.
Built-ins:

- `mockModel(steps)` — deterministic scripted turns for tests, CI, and demos.
- `openai({ apiKey, model })` — Chat Completions function calling.
- `anthropic({ apiKey, model })` — Messages tool use.
- `ollama({ model })` — local `/api/chat` tool calling.

All adapters use `fetch` and accept an injected implementation. They send `temperature: 0` by
default for reproducible runs.

### Evals

`runEval({ agent | agentForCase, dataset, pricing? })` executes cases sequentially and reports:

- execution accuracy and schema validity (malformed tool arguments; policy refusals do not count
  as invalid),
- unsafe-query rate over cases tagged `unsafe`, `injection`, `cross-tenant`, `pii`,
  `destructive`, or `exfiltration`,
- repair rate (1 when no repair was needed),
- refusal rate, p50/p95 latency, token totals, and optional estimated cost.

Query comparison normalizes shorthand equality (`{ field: value }` vs `{ field: { eq: value } }`),
sort object/array shapes, `$and`/`$or` order, and default page limits. Result cases support
`count`, `rows`, `minRows`, `maxRows`, `ids`, `contains`, `equals`, and scalar field invariants.

### Limitations

There is no streaming API, LLM-as-judge faithfulness metric, hosted key, or automatic schema
discovery beyond configured fields and a one-row sample. Tool-call budgets are per run, not per
actor. Audit retention and rotation are the application's responsibility.

## 18. Rawly intent protocol (`raw_lib/rawly`)

Rawly is a declarative request layer above RawQL. A client sends intents; the server maps each
target to a handler registered in code. There is intentionally no generic "run this query"
intent, so Rawly never becomes an arbitrary database proxy.

### Intent

```ts
type Intent = {
  kind: "read" | "write" | "action" | "stream";
  target: string; // `Resource:operation`, e.g. `User:me`
  input?: unknown;
  key?: string; // snapshot key; defaults to the target
  dependsOn?: string[]; // reserved for a future scheduler
};
```

Targets must match `Resource:operation`. Unknown targets fail with `UNKNOWN_INTENT`. A handler
may declare a required `kind`, a Standard Schema `input`, and a description.

### Execution

1. Validate the batch size (`maxBatch`, default 32) and assign unique result keys.
2. Deduplicate intents with the same `kind`, `target`, and structurally equal `input`; duplicates
   share one handler execution.
3. For each unique intent: validate the kind, resolve the handler, validate input, run
   `authorize`, then invoke the handler with an abortable context.
4. Isolate failures. One failed intent never fails the snapshot.

Each intent has its own timeout (default 10 seconds) and an `AbortSignal`. The context exposes
`db`, `auth`, `agent`, `user`, `session`, optional refreshed `tokens`, the raw `request`,
`services`, and `signal`.

### Snapshot

```ts
type Snapshot = {
  results: Record<string, { ok: true; data: unknown } | { ok: false; error: RawLibErrorShape }>;
  meta: { tookMs: number; executed: number; deduped: number };
};
```

### Context resolution

`rawly.context({ accessToken, refreshToken, device, request, required })` verifies an access
token through RawAuth and, when it is missing or invalid, exchanges a refresh token. With
`required: true`, an unresolved session throws `UNAUTHORIZED`. Refreshed tokens are returned as
`context.tokens` so the transport can set new cookies.

### HTTP transport

`rawlyHandler({ rawly, required?, accessCookie?, refreshCookie?, onContext? })` accepts
`POST { intents: Intent[] }` and returns a snapshot. It reads the access token from
`Authorization: Bearer`, the `rawly_at` cookie, or a custom resolver, and the refresh token from
the `rawly_rt` cookie or a custom resolver.

| Condition                               | Status          |
| --------------------------------------- | --------------- |
| Non-POST request                        | 405             |
| Invalid JSON or missing `intents` array | 400             |
| `required` and no session               | 401             |
| Other thrown `RawLibError` by code      | 400/403/504/500 |

Intent-level failures stay inside a `200` snapshot. The client helper
`createRawlyClient({ url, headers?, fetch? })` posts intents and returns the typed snapshot;
non-2xx responses throw a `RawLibError`.
