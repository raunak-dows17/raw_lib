# ADR-0006: SQL adapters over a JSON document column

## Status

Accepted.

## Context

RawQL's value is that application code does not change when the database changes. Adding SQL
support therefore has two possible shapes:

1. Map each entity to a relational schema and translate RawQL into SQL over typed columns.
2. Store the RawQL document as JSON and translate only the parts SQL can express faithfully.

The first option requires schema definitions, column mappings, migrations, and a second source
of truth for every entity. It also cannot represent optional or nested fields without more
metadata. The second option keeps the adapter contract identical to the memory and Mongo
adapters, but risks reimplementing sorting, projection, and pipeline semantics per dialect.

## Decision

SQLite and Postgres store each row as `id` plus a document column: `doc TEXT` in SQLite and
`doc JSONB` in Postgres. The adapter compiles `where` to SQL and pushes it down. Sorting,
selection, pagination, and pipeline stages run through the same shared runtime as the memory
adapter.

- **Filters** are the only pushed-down stage because they determine how many rows leave the
  database and because SQL can express them exactly with type guards.
- **Type guards** keep JSON semantics: numbers do not match numeric strings, booleans do not
  match `0`/`1`, `eq: null` matches only explicit JSON null, and `exists: false` matches a
  missing path.
- **Updates** are shallow merges of top-level keys. The id field is never changed.
- **Tables** are created lazily unless `autoCreate: false`. Postgres adds a GIN index on `doc`.
- **Drivers** are optional: `node:sqlite` is built into Node 22.5+, and `pg` is an optional peer.
  Tests run Postgres through PGlite so CI needs no server.

## Consequences

- Switching from memory to SQLite, Postgres, or Mongo is a one-line adapter change.
- Behaviour stays identical because sort, page, select, and pipeline share one implementation.
- Filter pushdown keeps common list/count queries efficient, but sorting and pagination happen
  after rows are fetched. Large tables need a relational adapter or generated columns, not this
  one.
- There are no per-field indexes beyond the optional GIN index; workloads that filter heavily on
  one field should add an expression index on `doc`.
- JSON documents are opaque to SQL migrations. Schema evolution is an application concern.
- The shared runtime receives decoded documents, so the database round trip is not streamed.
