# ADR-0007: Intent-based orchestration with Rawly

## Status

Accepted.

## Context

A typical screen needs several pieces of data at once: the current user, a list of orders, a
counter, and a permission check. REST forces one endpoint per resource, so clients make several
round trips and each endpoint re-implements auth, validation, and shaping. GraphQL solves the
shape problem but introduces a schema, resolvers, and a query language that can expose more of
the data layer than intended.

RawQL already provides typed data access, RawAuth provides sessions, and the agent provides
guarded execution. What is missing is a small server-side composition layer that says "these are
the operations this product supports" and lets a client request several of them at once.

## Decision

Rawly resolves declarative intents against handlers registered in code:

- An intent is `{ kind, target, input?, key? }`, where `target` is `Resource:operation`.
- A handler is a function `(context, input) => output`, optionally with a required kind and a
  Standard Schema input.
- The engine deduplicates identical intents, isolates failures, enforces per-intent timeouts,
  and returns one snapshot with `results` and `meta`.
- Context resolution composes RawQL, RawAuth, and the agent: verify the access token, exchange a
  refresh token when needed, and expose `user`, `session`, `request`, `services`, and `signal`.
- The HTTP transport is a Web-standard `POST` handler so it runs unchanged in Next.js, Hono,
  Bun, Deno, and Workers. A typed client posts intent batches.

There is deliberately no generic query or SQL intent. Every capability is a named handler with
its own authorization and input validation. `authorize` can reject a target before the handler
runs.

Dependency-aware scheduling (`dependsOn`) and streaming intents are represented in the types but
not scheduled in this version. Intents run concurrently.

## Consequences

- Clients request what they need in one round trip, and the server owns the data shape.
- Auth, validation, and authorization live in one place per intent instead of per endpoint.
- The API surface is explicit and auditable: the set of registered targets is the API.
- Adding a screen usually means adding a handler, not a new transport or schema.
- The snapshot is not a GraphQL replacement: there is no field selection inside a handler's
  output, no persisted query language, and no cross-intent dependency graph yet.
- Handlers can still make poor choices (for example, an unbounded list). RawQL limits and
  per-intent timeouts bound the damage, but handler code remains application code.
