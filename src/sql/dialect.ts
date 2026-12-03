import type { Capability } from "../core/types/capability";
import type { CompiledWhere } from "../core/types/normalized";
import type { SqlParams } from "./params";

export type CompareOp = "gt" | "gte" | "lt" | "lte";
export type TextOp = "contains" | "startsWith" | "endsWith";

const SQL_COMPARE: Record<CompareOp, string> = {
  gt: ">",
  gte: ">=",
  lt: "<",
  lte: "<=",
};

export function sqlCompare(op: CompareOp): string {
  return SQL_COMPARE[op];
}

/**
 * A dialect knows how to store a JSON document and how to express RawQL's
 * database-independent filters over it. Everything above this seam is shared.
 */
export interface SqlDialect {
  readonly name: string;
  readonly capabilities: ReadonlySet<Capability>;
  quote(identifier: string): string;
  placeholder(index: number): string;
  normalize(value: unknown): unknown;
  createTableSql(table: string): string[];
  jsonParam(value: unknown, params: SqlParams): string;
  merge(doc: string, patch: Record<string, unknown>, params: SqlParams): string;
  jsonValue(field: string, params: SqlParams): string;
  jsonType(field: string, params: SqlParams): string;
  exists(field: string, params: SqlParams): string;
  isNull(field: string, params: SqlParams): string;
  equals(field: string, value: unknown, params: SqlParams): string;
  compare(field: string, op: CompareOp, value: unknown, params: SqlParams): string;
  inArray(field: string, values: unknown[], params: SqlParams): string;
  textMatch(field: string, op: TextOp, value: string, params: SqlParams): string;
  /** ORDER BY expression for a JSON field. Nulls sort last in both directions. */
  orderBy(field: string, direction: "asc" | "desc", params: SqlParams): string;
  not(expression: string): string;
  translateError?(error: unknown): Error | undefined;
}

export function compileWhere(
  where: CompiledWhere | undefined,
  dialect: SqlDialect,
  params: SqlParams,
): string {
  if (!where) return "1 = 1";

  switch (where.kind) {
    case "and":
      return `(${where.clauses.map((clause) => compileWhere(clause, dialect, params)).join(" AND ")})`;
    case "or":
      return `(${where.clauses.map((clause) => compileWhere(clause, dialect, params)).join(" OR ")})`;
    case "not":
      return dialect.not(compileWhere(where.clause, dialect, params));
    case "comparison": {
      if (where.op === "eq") return dialect.equals(where.field, where.value, params);
      if (where.op === "ne") {
        return dialect.not(dialect.equals(where.field, where.value, params));
      }
      return dialect.compare(where.field, where.op, where.value, params);
    }
    case "array": {
      const expression = dialect.inArray(where.field, where.value, params);
      return where.op === "in" ? expression : dialect.not(expression);
    }
    case "text":
      return dialect.textMatch(where.field, where.op, where.value, params);
    case "presence": {
      const expression =
        where.op === "exists"
          ? dialect.exists(where.field, params)
          : dialect.isNull(where.field, params);
      return where.value ? expression : dialect.not(expression);
    }
  }
}
