import type { CompiledWhere, NormalizedSort } from "./types/normalized";
import { clone, compareValues, getPath, setPath, valuesEqual } from "./utils";

export function applyPage(
  rows: Record<string, unknown>[],
  page?: { limit: number; offset: number },
): Record<string, unknown>[] {
  if (!page) return rows;
  return rows.slice(page.offset, page.offset + page.limit);
}

export function applySort(
  rows: Record<string, unknown>[],
  sort?: NormalizedSort,
): Record<string, unknown>[] {
  if (!sort || sort.length === 0) return rows;

  const copy = [...rows];
  copy.sort((left, right) => {
    for (const { field, direction } of sort) {
      const leftValue = getPath(left, field);
      const rightValue = getPath(right, field);
      const leftNull = leftValue === null || leftValue === undefined;
      const rightNull = rightValue === null || rightValue === undefined;

      if (leftNull && rightNull) continue;
      if (leftNull) return 1;
      if (rightNull) return -1;

      const result = compareValues(leftValue, rightValue);
      if (Number.isNaN(result)) continue;
      if (result !== 0) return direction === "asc" ? result : -result;
    }
    return 0;
  });

  return copy;
}

export function applySelect(
  row: Record<string, unknown>,
  select?: string[],
): Record<string, unknown> {
  if (!select) return clone(row);

  const output: Record<string, unknown> = {};
  for (const field of select) {
    const value = getPath(row, field);
    if (value !== undefined) setPath(output, field, clone(value));
  }
  return output;
}

export function matches(row: Record<string, unknown>, where?: CompiledWhere): boolean {
  if (!where) return true;

  switch (where.kind) {
    case "and":
      return where.clauses.every((clause) => matches(row, clause));
    case "or":
      return where.clauses.some((clause) => matches(row, clause));
    case "not":
      return !matches(row, where.clause);
    case "comparison": {
      const value = getPath(row, where.field);
      switch (where.op) {
        case "eq":
          return equalFieldValue(value, where.value);
        case "ne":
          return !equalFieldValue(value, where.value);
        case "gt":
          return compareForOrder(value, where.value) > 0;
        case "gte":
          return compareForOrder(value, where.value) >= 0;
        case "lt":
          return compareForOrder(value, where.value) < 0;
        case "lte":
          return compareForOrder(value, where.value) <= 0;
      }
      return false;
    }
    case "array": {
      const value = getPath(row, where.field);
      const values = Array.isArray(value) ? value : [value];

      if (where.op === "in") {
        return values.some((item) => where.value.some((candidate) => valuesEqual(item, candidate)));
      }

      return values.every((item) =>
        where.value.every((candidate) => !valuesEqual(item, candidate)),
      );
    }
    case "text": {
      const value = getPath(row, where.field);
      if (typeof value !== "string") return false;

      const haystack = value.toLowerCase();
      const needle = where.value.toLowerCase();

      switch (where.op) {
        case "contains":
          return haystack.includes(needle);
        case "startsWith":
          return haystack.startsWith(needle);
        case "endsWith":
          return haystack.endsWith(needle);
      }
      return false;
    }
    case "presence": {
      const value = getPath(row, where.field);
      return where.op === "exists"
        ? (value !== undefined) === where.value
        : (value == null) === where.value;
    }
    default:
      return false;
  }
}

/**
 * Equality with MongoDB-style array semantics: a scalar query matches an array
 * element, while an array query must match the whole array. This keeps `eq`
 * consistent with `in` across the memory, SQL, and Mongo adapters.
 */
function equalFieldValue(fieldValue: unknown, queryValue: unknown): boolean {
  if (Array.isArray(fieldValue) && !Array.isArray(queryValue)) {
    return fieldValue.some((item) => valuesEqual(item, queryValue));
  }
  return valuesEqual(fieldValue, queryValue);
}

export function compareForOrder(left: unknown, right: unknown): number {
  if (left instanceof Date) left = left.getTime();
  if (right instanceof Date) right = right.getTime();

  if (typeof left === "number" && typeof right === "number") return left - right;
  if (typeof left === "string" && typeof right === "string") {
    return left < right ? -1 : left > right ? 1 : 0;
  }
  if (typeof left === "boolean" && typeof right === "boolean") {
    return Number(left) - Number(right);
  }
  if (left === right) return 0;

  return Number.NaN;
}
