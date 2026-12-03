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

export const sqliteDialect: SqlDialect = {
  name: "sqlite",
  capabilities: new Set<Capability>(CAPABILITIES),

  quote(identifier: string): string {
    return identifier
      .split(".")
      .map((part) => `"${part.replace(/"/g, '""')}"`)
      .join(".");
  },

  placeholder(index: number): string {
    // Numbered placeholders let a generated expression (such as a JSON path)
    // appear more than once without binding its value twice.
    return `?${index}`;
  },

  normalize(value: unknown): unknown {
    return value instanceof Date ? value.toISOString() : value;
  },

  createTableSql(table: string): string[] {
    return [`CREATE TABLE IF NOT EXISTS ${table} (id TEXT PRIMARY KEY, doc TEXT NOT NULL)`];
  },

  jsonParam(value: unknown, params: SqlParams): string {
    return params.add(JSON.stringify(value));
  },

  merge(doc: string, patch: Record<string, unknown>, params: SqlParams): string {
    let expression = doc;

    for (const [key, value] of Object.entries(patch)) {
      const serialized = JSON.stringify(value);
      if (serialized === undefined) continue;
      expression = `json_set(${expression}, ${params.add(literalPath(key))}, json(${params.add(serialized)}))`;
    }

    return expression;
  },

  jsonValue(field: string, params: SqlParams): string {
    return `json_extract(doc, ${params.add(pathString(field))})`;
  },

  jsonType(field: string, params: SqlParams): string {
    return `json_type(doc, ${params.add(pathString(field))})`;
  },

  exists(field: string, params: SqlParams): string {
    return `${this.jsonType(field, params)} IS NOT NULL`;
  },

  isNull(field: string, params: SqlParams): string {
    return `(${this.jsonType(field, params)} IS NULL OR ${this.jsonType(field, params)} = 'null')`;
  },

  equals(field: string, value: unknown, params: SqlParams): string {
    const type = this.jsonType(field, params);
    if (value === undefined) return `${type} IS NULL`;
    if (value === null) return `${type} = 'null'`;

    const json = this.jsonValue(field, params);

    if (Array.isArray(value)) {
      return `(${type} = 'array' AND raw_lib_json_equal(${json}, ${params.add(
        JSON.stringify(value),
      )}) = 1)`;
    }

    // MongoDB-style equality: a scalar matches either an equal value or an
    // element of an array field. Parameters are added in SQL text order.
    const scalar = candidate(json, type, value, params);
    const elementPath = params.add(pathString(field));
    const element = candidate("je.value", "je.type", value, params);

    return `(${scalar} OR (${type} = 'array' AND EXISTS (SELECT 1 FROM json_each(doc, ${elementPath}) AS je WHERE ${element})))`;
  },

  compare(field: string, op: CompareOp, value: unknown, params: SqlParams): string {
    const operator = sqlCompare(op);

    if (typeof value === "number") {
      return `(${this.jsonType(field, params)} IN ('integer', 'real') AND ${this.jsonValue(
        field,
        params,
      )} ${operator} ${params.add(value)})`;
    }

    if (typeof value === "string") {
      return `(${this.jsonType(field, params)} = 'text' AND ${this.jsonValue(
        field,
        params,
      )} ${operator} ${params.add(value)})`;
    }

    if (typeof value === "boolean") {
      return `(${this.jsonType(field, params)} IN ('true', 'false') AND ${this.jsonValue(
        field,
        params,
      )} ${operator} ${params.add(value ? 1 : 0)})`;
    }

    return "0";
  },

  inArray(field: string, values: unknown[], params: SqlParams): string {
    if (values.length === 0) return "0";

    const caseType = this.jsonType(field, params);
    const elementPath = params.add(pathString(field));
    const elements = values
      .map((value) => candidate("je.value", "je.type", value, params))
      .join(" OR ");
    const scalars = values
      .map((value) =>
        candidate(this.jsonValue(field, params), this.jsonType(field, params), value, params),
      )
      .join(" OR ");

    return `(CASE WHEN ${caseType} = 'array' THEN EXISTS (SELECT 1 FROM json_each(doc, ${elementPath}) AS je WHERE ${elements}) ELSE (${scalars}) END)`;
  },

  orderBy(field: string, direction: "asc" | "desc", params: SqlParams): string {
    const rank = this.jsonValue(field, params);
    const value = this.jsonValue(field, params);
    const order = direction === "asc" ? "ASC" : "DESC";
    return `(CASE WHEN ${rank} IS NULL THEN 1 ELSE 0 END) ASC, ${value} ${order}`;
  },

  textMatch(field: string, op: TextOp, value: string, params: SqlParams): string {
    // `raw_lib_lower` is a JS-backed SQL function registered by the adapter, so
    // case folding matches the memory adapter for non-ASCII text too.
    return `(${this.jsonType(field, params)} = 'text' AND raw_lib_lower(${this.jsonValue(
      field,
      params,
    )}) LIKE raw_lib_lower(${params.add(likePattern(op, value))}) ESCAPE '\\')`;
  },

  not(expression: string): string {
    return `(${expression}) IS NOT 1`;
  },

  translateError(error: unknown): Error | undefined {
    if (
      error instanceof Error &&
      /unique constraint failed|constraint failed: .*\.id/i.test(error.message)
    ) {
      return new RawLibError("CONFLICT", error.message, undefined, { cause: error });
    }
    return undefined;
  },
};

function pathString(field: string): string {
  const parts = field.split(".");
  return `$${parts.map((part) => `."${part.replace(/"/g, '""')}"`).join("")}`;
}

function literalPath(key: string): string {
  return `$."${key.replace(/"/g, '""')}"`;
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

function candidate(
  valueExpression: string,
  typeExpression: string,
  value: unknown,
  params: SqlParams,
): string {
  if (value === undefined) return `${typeExpression} IS NULL`;
  if (value === null) return `${typeExpression} = 'null'`;

  if (typeof value === "boolean") {
    return `(${typeExpression} IN ('true', 'false') AND ${valueExpression} = ${params.add(
      value ? 1 : 0,
    )})`;
  }

  if (typeof value === "number") {
    return `(${typeExpression} IN ('integer', 'real') AND ${valueExpression} = ${params.add(
      value,
    )})`;
  }

  if (typeof value === "string") {
    return `(${typeExpression} = 'text' AND ${valueExpression} = ${params.add(value)})`;
  }

  return `(${typeExpression} IN ('object', 'array') AND raw_lib_json_equal(${valueExpression}, ${params.add(
    JSON.stringify(value),
  )}) = 1)`;
}
