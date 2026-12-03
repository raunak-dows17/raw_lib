import { applySort, compareForOrder, matches } from "./matching";
import type { NormalizedPipelineStep } from "./types/normalized";
import type { Agg, GroupSpec, UnwindSpec } from "./types/query";
import { clone, deletePath, getPath, setOwn, setPath, valuesEqual } from "./utils";

export type RowSource = (
  collection: string,
) => Promise<Record<string, unknown>[]> | Record<string, unknown>[];

export async function runPipeline(
  rows: Record<string, unknown>[],
  pipeline: NormalizedPipelineStep[],
  source: RowSource,
): Promise<Record<string, unknown>[]> {
  let current = rows.map((row) => clone(row));

  for (const step of pipeline) {
    if ("$match" in step) {
      current = current.filter((row) => matches(row, step.$match));
    } else if ("$sort" in step) {
      current = applySort(current, step.$sort);
    } else if ("$limit" in step) {
      current = current.slice(0, step.$limit);
    } else if ("$skip" in step) {
      current = current.slice(step.$skip);
    } else if ("$project" in step) {
      current = current.map((row) => applyProject(row, step.$project));
    } else if ("$group" in step) {
      current = applyGroup(current, step.$group);
    } else if ("$addFields" in step) {
      current = current.map((row) => applyAddFields(row, step.$addFields));
    } else if ("$unwind" in step) {
      current = applyUnwind(current, step.$unwind);
    } else if ("$lookup" in step) {
      current = await applyLookup(current, step.$lookup, source);
    } else if ("$count" in step) {
      current = [{ [step.$count]: current.length }];
    }
  }

  return current;
}

function applyProject(
  row: Record<string, unknown>,
  project: Record<string, 0 | 1>,
): Record<string, unknown> {
  const entries = Object.entries(project);
  const includes = entries.filter(([, flag]) => flag === 1).map(([key]) => key);
  const excludes = new Set(entries.filter(([, flag]) => flag === 0).map(([key]) => key));

  if (includes.length === 0) {
    const output = clone(row);
    for (const key of excludes) delete output[key];
    return output;
  }

  const output: Record<string, unknown> = {};
  for (const key of includes) {
    if (excludes.has(key)) continue;
    const value = getPath(row, key);
    if (value !== undefined) setPath(output, key, clone(value));
  }
  return output;
}

function applyAddFields(
  row: Record<string, unknown>,
  fields: Record<string, unknown>,
): Record<string, unknown> {
  const output = clone(row);
  for (const [key, value] of Object.entries(fields)) {
    setPath(output, key, clone(value));
  }
  return output;
}

function applyGroup(rows: Record<string, unknown>[], group: GroupSpec): Record<string, unknown>[] {
  const groups = new Map<string, { id: unknown; rows: Record<string, unknown>[] }>();

  for (const row of rows) {
    const id =
      typeof group.by === "string"
        ? getPath(row, group.by)
        : Object.fromEntries(
            Object.entries(group.by).map(([key, field]) => [key, getPath(row, field)]),
          );

    const key = JSON.stringify(id) ?? "undefined";
    const existing = groups.get(key);

    if (existing) {
      existing.rows.push(row);
    } else {
      groups.set(key, { id, rows: [row] });
    }
  }

  const output: Record<string, unknown>[] = [];

  for (const { id, rows: groupRows } of groups.values()) {
    const result: Record<string, unknown> = { _id: id };

    for (const [name, spec] of Object.entries(group.fields ?? {})) {
      setOwn(result, name, aggregateField(groupRows, spec));
    }

    output.push(result);
  }

  return output;
}

function aggregateField(rows: Record<string, unknown>[], spec: Agg): unknown {
  const values = rows.map((row) => (spec.field ? getPath(row, spec.field) : 1));

  switch (spec.op) {
    case "count":
      return values.filter((value) => value !== undefined && value !== null).length;
    case "sum":
      return values.reduce<number>(
        (sum, value) => sum + (typeof value === "number" ? value : 0),
        0,
      );
    case "avg": {
      const numbers = values.filter((value): value is number => typeof value === "number");
      return numbers.length === 0
        ? null
        : numbers.reduce((sum, value) => sum + value, 0) / numbers.length;
    }
    case "min": {
      const defined = values.filter((value) => value !== undefined && value !== null);
      return defined.length === 0
        ? null
        : defined.reduce((min, value) => (compareForOrder(value, min) < 0 ? value : min));
    }
    case "max": {
      const defined = values.filter((value) => value !== undefined && value !== null);
      return defined.length === 0
        ? null
        : defined.reduce((max, value) => (compareForOrder(value, max) > 0 ? value : max));
    }
  }
}

function applyUnwind(
  rows: Record<string, unknown>[],
  unwind: UnwindSpec,
): Record<string, unknown>[] {
  const path = typeof unwind === "string" ? unwind : unwind.path;
  const preserve =
    typeof unwind === "string" ? false : (unwind.preserveNullAndEmptyArrays ?? false);
  const output: Record<string, unknown>[] = [];

  for (const row of rows) {
    const value = getPath(row, path);

    if (Array.isArray(value)) {
      if (value.length === 0) {
        if (preserve) {
          const copy = clone(row);
          deletePath(copy, path);
          output.push(copy);
        }
      } else {
        for (const item of value) {
          const copy = clone(row);
          setPath(copy, path, clone(item));
          output.push(copy);
        }
      }
    } else if (value === null || value === undefined) {
      if (preserve) output.push(clone(row));
    } else {
      output.push(clone(row));
    }
  }

  return output;
}

async function applyLookup(
  rows: Record<string, unknown>[],
  lookup: {
    from: string;
    localField: string;
    foreignField: string;
    as: string;
    pipeline?: NormalizedPipelineStep[];
  },
  source: RowSource,
): Promise<Record<string, unknown>[]> {
  const foreign = await source(lookup.from);

  const output: Record<string, unknown>[] = [];

  for (const row of rows) {
    const local = getPath(row, lookup.localField);

    let joined = foreign
      .filter((candidate) => valuesEqual(getPath(candidate, lookup.foreignField), local))
      .map((candidate) => clone(candidate));

    if (lookup.pipeline && lookup.pipeline.length > 0) {
      joined = await runPipeline(joined, lookup.pipeline, source);
    }

    const joinedRow = clone(row);
    setPath(joinedRow, lookup.as, joined);
    output.push(joinedRow);
  }

  return output;
}
