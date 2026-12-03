# Changelog

All notable changes to `raw_lib`. The format follows [Keep a Changelog](https://keepachangelog.com/)
and the project follows [Semantic Versioning](https://semver.org/).

## [2.2.4] - 2026-12-03

Security and correctness hardening from the 2.2.3 audit.

### Security

- **Fail-closed writes.** Empty logical filters (`$and: []`, `$or: []`, `$not: {}`) and filters
  that compile to nothing are rejected instead of updating or deleting every row. Writes validate
  the compiled filter.
- **Prototype-pollution guard.** Field paths containing `__proto__`, `constructor`, or
  `prototype` are rejected in filters, selects, pipelines, Val schemas, and Rawly results.
- **Atomic auth.** Concurrent refresh rotation uses compare-and-set, so exactly one caller wins;
  registration serializes on the email/username/phone identity. Add database unique indexes for
  cross-process enforcement.
- **Fail-closed tenant scope.** A configured agent `tenantScope` that resolves to nothing rejects
  the request, and `$lookup` pipelines are scoped with the same tenant filter.
- **Redaction cannot be queried.** Redacted fields are denied in filters, sorts, and grouping,
  including nested lookup output.
- **Rawly cookie rotation.** The HTTP handler writes rotated access/refresh tokens back as
  `HttpOnly` cookies so repeated requests stay authenticated.

### Fixed

- OpenAI history replay includes tool-call ids.
- SQL adapters push `ORDER BY`/`LIMIT`/`OFFSET` into SQL and make `get` deterministic.
- SQLite accepts an empty `create` batch; memory reports duplicate ids as `CONFLICT`.
- `undefined` update fields are skipped consistently across adapters.
- Scalar equality matches array elements consistently across memory, SQL, and Mongo.
- Rawly can map intent failures to HTTP statuses with `failOnIntentError`.
- Rawly HTTP supports `maxBodyBytes` (1 MiB default) and a `cors` option that answers preflights,
  rejects unknown origins, and validates credentials/origin combinations.
- Acknowledged writes expose the matched row count in `meta.matched`.
- Agent pipelines clamp `$limit` (including nested `$lookup` pipelines) to `maxRows`.
- Agent `describe_entity` schema sampling goes through the policy guard, so it respects tenant
  scope instead of reading an arbitrary row.
- OTP login refuses codes issued for non-login purposes, and the auth secret minimum is measured
  in UTF-8 bytes.

## [2.2.3] - 2026-12-01

### Fixed

- `isRawLibError` now recognizes `RawLibError` values created by another bundled entry point.
  Previously an error thrown from the main export failed `instanceof` inside `raw_lib/rawly`,
  so handlers collapsed domain errors such as `FORBIDDEN` and `NOT_FOUND` to
  `INTERNAL_ERROR`. A regression test covers the cross-bundle case.

## [2.2.0] - 2026-11-30

Adds SQL adapters with the same RawQL language and `raw_lib/rawly`, an intent-based
orchestration layer above RawQL, RawAuth, and the data agent.

### Added

- **SQLite adapter** (`raw_lib/sqlite`) — JSON documents in a `TEXT` column, filters compiled
  to SQL, and the built-in `node:sqlite` driver (Node 22.5+, no native dependency).
- **Postgres adapter** (`raw_lib/postgres`) — JSONB documents, GIN indexing, optional `pg` peer
  dependency, schema support, and lazy table creation.
- **Shared SQL layer** — one adapter implementation, dialect-specific SQL for filters, type
  guards that preserve JSON semantics, escaped case-insensitive text matching, and array
  membership.
- **Rawly** (`raw_lib/rawly`) — declarative `Resource:operation` intents resolved by registered
  handlers, deduplication, per-intent isolation and timeouts, Standard Schema input validation,
  authorization, and a typed snapshot.
- **Rawly transports** — a Web-standard `POST` handler with bearer/cookie auth and refresh
  exchange, plus a typed client with header merging and error mapping.
- **Examples and docs** — `examples/rawly-express`, SQL adapter and Rawly sections in the README
  and protocol spec, ADR-0006 and ADR-0007.

### Changed

- Filter, sort, selection, pagination, and pipeline execution moved into shared core modules
  (`matching`, `pipeline-runtime`) so memory, Mongo, SQLite, and Postgres use the same
  semantics.
- `UNKNOWN_INTENT` is a first-class error code.
- Builds preserve `node:` import prefixes, required by `node:sqlite`.

### Tests

- The shared adapter contract now runs against SQLite (in-memory) and Postgres (PGlite), in
  addition to memory and Mongo.
- Rawly has unit coverage for registry, execution, dedupe, authorization, validation, timeouts,
  HTTP status mapping, and the client, plus an auth integration test.

## [2.1.0] - 2026-11-25

Adds the optional, zero-dependency `raw_lib/agent` subpath: a policy-enforced natural-language
interface to RawQL. The model emits a typed query; deterministic code guards and executes it.

### Added

- **Data agent** — `createDataAgent` with a bounded `discover → plan → guard → execute → repair
  → answer` loop, citations, policy decisions, and per-run stats.
- **Guarded tools** — `defineAgentTools` exposes `describe_entity`, `query`, `aggregate`, and
  `explain` with JSON schemas and typed execution.
- **Policy engine** — read-only defaults, entity allowlists, field deny/redaction lists,
  server-side tenant scoping, page/row/pipeline/tool/token/time budgets, and approval-gated
  writes.
- **Audit store** — `createAuditStore` persists runs through RawQL and scrubs PII from stored
  queries.
- **Model adapters** — `openai`, `anthropic`, and `ollama` over native tool calling and `fetch`,
  plus deterministic `mockModel` for tests and CI.
- **Eval harness** — `runEval` reports execution accuracy, schema validity, unsafe-query rate,
  repair rate, refusal rate, p50/p95 latency, tokens, and optional cost, with normalized query
  comparison and result invariants.
- **Examples** — agent console, eval runner with golden/adversarial datasets, and a read-only
  MCP server.

### Security

- Forbidden operations are never executed; the model only sees a typed error.
- Tenant scope is injected after the model produces a query.
- `denyFields` blocks selection and filtering; `redactFields` masks results before they reach
  the model.
- Raw regex, unknown operators, unknown pipeline stages, and unapproved lookup targets are
  rejected.
- Audit queries replace email, phone, password, token, secret, and OTP values with
  `[redacted]`.

## [2.0.0] - 2026-11-24

The first release of the rewritten toolkit. 1.x remains available on the `main` branch and the
`v1-final` tag. See [MIGRATION.md](./MIGRATION.md) for the upgrade guide.

### Added

- **RawQL core** — typed `list`, `get`, `create`, `update`, `delete`, `count`, and `aggregate`
  operations with a normalized query protocol and adapter capability checks.
- **Memory adapter** — reference adapter with the full filter, sort, select, pagination, and
  pipeline surface.
- **MongoDB adapter** (`raw_lib/mongo`) — native driver, lazy connections, logical ID mapping,
  escaped case-insensitive text filters, and pipeline translation.
- **Shared adapter contract suite** — the same behavioral tests run against memory and MongoDB.
- **Typed entity sugar** — `db.entity<T>("users")` with `list`, `get`, `create`, `update`,
  `delete`, `count`, and `aggregate`.
- **RawVal** (`raw_lib/val`) — Standard Schema bridge for zod, valibot, and arktype, plus a
  zero-dependency `v` builder with `object`, `array`, `record`, `union`, `date`, `enum`,
  `literal`, and string/number rules.
- **RawAuth** (`raw_lib/auth`) — registration, password login, OTP login, access/refresh tokens,
  refresh rotation with family revocation, device fingerprint policies, session administration,
  audit hooks, and custom password hashers.
- **OTP delivery** — `twilio()` for SMS, `sendgrid()` for email, and `otpRouter()` for channel
  routing, all over `fetch`.
- **Packaging** — dual ESM/CJS builds, per-subpath type declarations, `npm pack` smoke tests for
  ESM, CJS, and TypeScript consumers.

### Changed

- Requests use `op`/`where`/`sort`/`page` instead of `type`/`filter`/`options`.
- Results are a discriminated union: `{ ok: true, data, meta? }` or `{ ok: false, error }`.
- Pipeline stages use neutral `$` keys and `$group` takes `{ by, fields }`.
- Mongo integration uses the native `mongodb` driver instead of Mongoose.
- Auth issues a short-lived access JWT plus a rotating opaque refresh token.
- Password hashing defaults to `scrypt` with a PBKDF2 Web Crypto fallback.
- OTP codes are stored as salted HMAC-SHA256 digests; contacts are stored as keyed hashes.

### Security

- `update` and `delete` require a non-empty `where`, blocking mass mutations.
- Refresh-token reuse revokes the whole session family.
- Device fingerprints never fail open once a session is bound.
- Unknown users and wrong passwords return identical errors, with dummy hashing to reduce
  timing differences.
- OTP verification enforces TTL, attempt caps, single-use consumption, and per-contact request
  throttling.
- Text filters escape regular-expression metacharacters.

### Removed

- SQL and Redis adapter stubs.
- Mongoose model registration.
- `populate` (use `$lookup` in an aggregate pipeline).
- `graphLookup` and `facet` pipeline stages.
- `revealCode` on OTP requests.
- The 1.x `rawql/*`, `rawval/*`, and `rawauth/*` deep imports.

[2.0.0]: https://github.com/raunak-dows17/raw_lib/releases/tag/v2.0.0
[2.1.0]: https://github.com/raunak-dows17/raw_lib/releases/tag/v2.1.0
