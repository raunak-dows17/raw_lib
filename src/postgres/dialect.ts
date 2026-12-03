import { RawLibError } from "../core/errors";
import type { Capability } from "../core/types/capability";
import { type CompareOp, type SqlDialect, sqlCompare, type TextOp } from "../sql/dialect";
import type { SqlParams } from "../sql/params";

const CAPABILITIES: Capability[] = [
  "filter.logical",
  "filter.comparison",
  "filter.array",
  "filter.text",
  "filter.presence",
  "sort",
  "select",
  "page.offset",
  "pipeline.match",
  "pipeline.group",
  "pipeline.sort",
  "pipeline.limit",
  "pipeline.skip",
  "pipeline.project",
  "pipeline.lookup",
  "pipeline.unwind",
  "pipeline.addFields",
  "pipeline.count",
  "atomic.update",
];

export const postgresDialect: SqlDialect = {
  name: "postgres",
  capabilities: new Set<Capability>(CAPABILITIES),

  quote(identifier: string): string {
    return identifier
      .split(".")
      .map((part) => `"${part.replace(/"/g, '""')}"`)
      .join(".");
  },

  placeholder(index: number): string {
    return `$${index}`;
  },

  normalize(value: unknown): unknown {
    return value instanceof Date ? value.toISOString() : value;
  },

  createTableSql(table: string): string[] {
    const indexName = `${table.replace(/"/g, "").replace(/\W+/g, "_")}_doc_gin`;
    return [
      `CREATE TABLE IF NOT EXISTS ${table} (id TEXT PRIMARY KEY, doc JSONB NOT NULL)`,
      `CREATE INDEX IF NOT EXISTS ${this.quote(indexName)} ON ${table} USING gin (doc jsonb_path_ops)`,
    ];
  },

  jsonParam(value: unknown, params: SqlParams): string {
    return `${params.add(JSON.stringify(value))}::jsonb`;
  },

  merge(doc: string, patch: Record<string, unknown>, params: SqlParams): string {
    if (Object.keys(patch).length === 0) return doc;
    return `(${doc} || ${params.add(JSON.stringify(patch))}::jsonb)`;
  },

  jsonValue(field: string, params: SqlParams): string {
    return `(doc #> (${params.add(pathParam(field))}::text[]))`;
  },

  jsonType(field: string, params: SqlParams): string {
    return `jsonb_typeof(${this.jsonValue(field, params)})`;
  },

  exists(field: string, params: SqlParams): string {
    return `${this.jsonValue(field, params)} IS NOT NULL`;
  },

  isNull(field: string, params: SqlParams): string {
    return `(${this.jsonValue(field, params)} IS NULL OR ${this.jsonValue(
      field,
      params,
    )} = 'null'::jsonb)`;
  },

  equals(field: string, value: unknown, params: SqlParams): string {
    const json = this.jsonValue(field, params);
    if (value === undefined) return `${json} IS NULL`;
    if (value === null) return `${json} = 'null'::jsonb`;

    const candidate = `${params.add(JSON.stringify(value))}::jsonb`;
    if (Array.isArray(value)) return `${json} = ${candidate}`;

    // MongoDB-style equality: a scalar also matches an element of an array.
    return `(${json} = ${candidate} OR (jsonb_typeof(${json}) = 'array' AND EXISTS (SELECT 1 FROM jsonb_array_elements(${json}) AS e WHERE e = ${candidate})))`;
  },

  compare(field: string, op: CompareOp, value: unknown, params: SqlParams): string {
    const operator = sqlCompare(op);
    const type = this.jsonType(field, params);
    const text = `(doc #>> (${params.add(pathParam(field))}::text[]))`;

    if (typeof value === "number") {
      return `(CASE WHEN ${type} = 'number' THEN ${text}::numeric ${operator} ${params.add(
        value,
      )} ELSE FALSE END)`;
    }

    if (typeof value === "string") {
      return `(CASE WHEN ${type} = 'string' THEN ${text} COLLATE "C" ${operator} ${params.add(
        value,
      )} ELSE FALSE END)`;
    }

    if (typeof value === "boolean") {
      return `(CASE WHEN ${type} = 'boolean' THEN ${text}::boolean ${operator} ${params.add(
        value,
      )} ELSE FALSE END)`;
    }

    return "FALSE";
  },

  inArray(field: string, values: unknown[], params: SqlParams): string {
    const valueExpression = this.jsonValue(field, params);
    const candidates = values
      .filter((value) => value !== undefined)
      .map((value) => `${params.add(JSON.stringify(value))}::jsonb`)
      .join(", ");

    const arrayCondition = candidates
      ? `EXISTS (SELECT 1 FROM jsonb_array_elements(${valueExpression}) AS e WHERE e IN (${candidates}))`
      : "FALSE";
    const scalarCondition = candidates ? `${valueExpression} IN (${candidates})` : "FALSE";
    const expression = `(CASE WHEN jsonb_typeof(${valueExpression}) = 'array' THEN ${arrayCondition} ELSE ${scalarCondition} END)`;

    return values.includes(undefined)
      ? `(${expression} OR ${valueExpression} IS NULL)`
      : expression;
  },

  orderBy(field: string, direction: "asc" | "desc", params: SqlParams): string {
    const value = `(doc #> (${params.add(pathParam(field))}::text[]))`;
    const order = direction === "asc" ? "ASC" : "DESC";
    return `${value} ${order} NULLS LAST`;
  },

  textMatch(field: string, op: TextOp, value: string, params: SqlParams): string {
    return `(jsonb_typeof(${this.jsonValue(field, params)}) = 'string' AND (doc #>> (${params.add(
      pathParam(field),
    )}::text[])) ILIKE ${params.add(likePattern(op, value))} ESCAPE '\\')`;
  },

  not(expression: string): string {
    return `(${expression}) IS NOT TRUE`;
  },

  translateError(error: unknown): Error | undefined {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      (error as { code?: string }).code === "23505"
    ) {
      return new RawLibError(
        "CONFLICT",
        error instanceof Error ? error.message : "A row with this id already exists",
        undefined,
        { cause: error },
      );
    }
    return undefined;
  },
};

function pathParam(field: string): string[] {
  return field.split(".");
}

function likePattern(op: TextOp, value: string): string {
  const escaped = value.replace(/[\\%_]/g, "\\$&");

  switch (op) {
    case "contains":
      return `%${escaped}%`;
    case "startsWith":
      return `${escaped}%`;
    case "endsWith":
      return `%${escaped}`;
  }
}
