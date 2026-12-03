import { randomUUID } from "node:crypto";
import { RawLibError } from "../errors";
import { applyPage, applySelect, applySort, matches } from "../matching";
import { runPipeline } from "../pipeline-runtime";
import type { Adapter, AdapterResult } from "../types/adapter";
import type { Capability } from "../types/capability";
import type { NormalizedQuery } from "../types/normalized";
import { clone, isPlainObject } from "../utils";

export type MemorySeed = Record<string, Record<string, unknown>[]>;

export type MemoryAdapterOptions = {
  seed?: MemorySeed;
};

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

export class MemoryAdapter implements Adapter {
  readonly name = "memory";
  readonly capabilities = new Set<Capability>(CAPABILITIES);

  private readonly store = new Map<string, Record<string, unknown>[]>();

  constructor(options: MemoryAdapterOptions = {}) {
    if (options.seed) this.seed(options.seed);
  }

  seed(data: MemorySeed): void {
    for (const [entity, rows] of Object.entries(data)) {
      const existing = this.store.get(entity) ?? [];
      const seeded = rows.map((input) => {
        const row = clone(input);
        if (row.id === undefined && row._id === undefined) {
          row.id = randomUUID();
        }
        return row;
      });
      this.store.set(entity, [...existing, ...seeded]);
    }
  }

  async execute<T>(query: NormalizedQuery): Promise<AdapterResult<T>> {
    switch (query.op) {
      case "list":
        return this.list<T>(query);
      case "get":
        return this.get<T>(query);
      case "create":
        return this.create<T>(query);
      case "update":
        return this.update<T>(query);
      case "delete":
        return this.delete<T>(query);
      case "count":
        return this.count<T>(query);
      case "aggregate":
        return this.aggregate<T>(query);
    }
  }

  private rows(entity: string): Record<string, unknown>[] {
    let rows = this.store.get(entity);
    if (!rows) {
      rows = [];
      this.store.set(entity, rows);
    }
    return rows;
  }

  private async list<T>(query: NormalizedQuery): Promise<AdapterResult<T>> {
    const filtered = this.rows(query.entity.name).filter((row) => matches(row, query.where));
    const sorted = applySort(filtered, query.sort);
    const paged = applyPage(sorted, query.page);
    const items = paged.map((row) => applySelect(row, query.select));

    return { kind: "items", items: items as T[], total: filtered.length };
  }

  private async get<T>(query: NormalizedQuery): Promise<AdapterResult<T>> {
    const row = this.rows(query.entity.name).find((candidate) => matches(candidate, query.where));

    return {
      kind: "item",
      item: row ? (applySelect(row, query.select) as T) : null,
    };
  }

  private async create<T>(query: NormalizedQuery): Promise<AdapterResult<T>> {
    const data = query.data;

    if (data === undefined) {
      throw new RawLibError("VALIDATION_FAILED", "`create` requires `data`");
    }

    const idField = query.entity.idField;
    const input = Array.isArray(data) ? data : [data];
    const rows = this.rows(query.entity.name);

    const created = input.map((item) => {
      if (!isPlainObject(item)) {
        throw new RawLibError(
          "VALIDATION_FAILED",
          "`create` data must be an object or an array of objects",
        );
      }

      const row = clone(item) as Record<string, unknown>;

      if (row[idField] === undefined || row[idField] === null || row[idField] === "") {
        row[idField] = randomUUID();
      }

      return row;
    });

    // Detect duplicate ids before inserting so a batch is all-or-nothing and
    // memory matches SQL primary-key and Mongo `_id` semantics.
    const seen = new Set<string>();
    for (const row of created) {
      const key = String(row[idField]);
      if (seen.has(key) || rows.some((existing) => String(existing[idField]) === key)) {
        throw new RawLibError("CONFLICT", `A row with ${idField} \`${key}\` already exists`);
      }
      seen.add(key);
    }

    rows.push(...created);

    if (Array.isArray(data)) {
      return { kind: "items", items: created.map((row) => clone(row)) as T[] };
    }

    return { kind: "item", item: clone(created[0] as Record<string, unknown>) as T };
  }

  private async update<T>(query: NormalizedQuery): Promise<AdapterResult<T>> {
    const rows = this.rows(query.entity.name);
    const indices: number[] = [];

    rows.forEach((row, index) => {
      if (matches(row, query.where)) indices.push(index);
    });

    if (indices.length === 0) {
      return { kind: "ack", matched: 0 };
    }

    if (!isPlainObject(query.data)) {
      throw new RawLibError("VALIDATION_FAILED", "`update` data must be an object");
    }

    const patch = clone(query.data) as Record<string, unknown>;
    delete patch[query.entity.idField];
    // `undefined` is not a JSON value; SQL and Mongo skip it on update.
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) delete patch[key];
    }

    for (const index of indices) {
      rows[index] = { ...rows[index], ...patch };
    }

    const first = rows[indices[0] as number] as Record<string, unknown>;
    const id = first[query.entity.idField];

    return {
      kind: "ack",
      matched: indices.length,
      id: id === undefined || id === null ? undefined : String(id),
    };
  }

  private async delete<T>(query: NormalizedQuery): Promise<AdapterResult<T>> {
    const rows = this.rows(query.entity.name);
    const kept: Record<string, unknown>[] = [];
    let removed = 0;
    let firstId: string | undefined;

    for (const row of rows) {
      if (matches(row, query.where)) {
        removed++;
        if (firstId === undefined) {
          const id = row[query.entity.idField];
          firstId = id === undefined || id === null ? undefined : String(id);
        }
      } else {
        kept.push(row);
      }
    }

    this.store.set(query.entity.name, kept);

    return { kind: "ack", matched: removed, id: firstId };
  }

  private async count<T>(query: NormalizedQuery): Promise<AdapterResult<T>> {
    const count = this.rows(query.entity.name).filter((row) => matches(row, query.where)).length;
    return { kind: "count", count };
  }

  private async aggregate<T>(query: NormalizedQuery): Promise<AdapterResult<T>> {
    const rows = await runPipeline(this.rows(query.entity.name), query.pipeline ?? [], (name) =>
      this.rows(name),
    );
    return { kind: "items", items: rows as T[] };
  }
}
