import { randomUUID } from "node:crypto";
import { RawLibError } from "../core/errors";
import { applySelect } from "../core/matching";
import { runPipeline } from "../core/pipeline-runtime";
import type { Adapter, AdapterResult } from "../core/types/adapter";
import type { Capability } from "../core/types/capability";
import type { NormalizedQuery, NormalizedSort } from "../core/types/normalized";
import { clone, isPlainObject } from "../core/utils";
import { compileWhere, type SqlDialect } from "./dialect";
import { SqlParams } from "./params";

export type SqlAdapterOptions = {
  /**
   * Create a table for each entity on first use. Turn this off in production if
   * migrations own the schema.
   */
  autoCreate?: boolean;
};

/**
 * Shared adapter for SQL databases that store a RawQL document in a JSON column.
 * Filters, sorting, and pagination are compiled to SQL; selection and pipeline
 * stages run through the same runtime as the memory adapter so behaviour stays
 * identical.
 */
export abstract class SqlAdapter implements Adapter {
  readonly name: string;
  readonly capabilities: ReadonlySet<Capability>;

  protected readonly autoCreate: boolean;
  private readonly ensured = new Map<string, Promise<void>>();

  constructor(
    protected readonly dialect: SqlDialect,
    options: SqlAdapterOptions = {},
  ) {
    this.name = dialect.name;
    this.capabilities = dialect.capabilities;
    this.autoCreate = options.autoCreate ?? true;
  }

  abstract close(): Promise<void>;

  async execute<T>(query: NormalizedQuery): Promise<AdapterResult<T>> {
    try {
      return await this.runQuery<T>(query);
    } catch (error) {
      const translated = this.dialect.translateError?.(error);
      if (translated) throw translated;
      throw error;
    }
  }

  /** Run one statement and return its rows. */
  protected abstract run(sql: string, params: unknown[]): Promise<Record<string, unknown>[]>;

  /** Prefix a collection with a schema, when the database has one. */
  protected tableName(collection: string): string {
    return collection;
  }

  private async runQuery<T>(query: NormalizedQuery): Promise<AdapterResult<T>> {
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

  private params(): SqlParams {
    return new SqlParams({
      placeholder: (index) => this.dialect.placeholder(index),
      normalize: (value) => this.dialect.normalize(value),
    });
  }

  private async table(collection: string): Promise<string> {
    const name = this.tableName(collection);
    await this.ensure(name);
    return this.dialect.quote(name);
  }

  private async ensure(collection: string): Promise<void> {
    if (!this.autoCreate) return;

    let pending = this.ensured.get(collection);
    if (!pending) {
      pending = (async () => {
        for (const sql of this.dialect.createTableSql(this.dialect.quote(collection))) {
          await this.run(sql, []);
        }
      })().catch((error) => {
        this.ensured.delete(collection);
        throw error;
      });
      this.ensured.set(collection, pending);
    }

    await pending;
  }

  private decode(value: unknown): Record<string, unknown> {
    if (typeof value === "string") {
      return JSON.parse(value) as Record<string, unknown>;
    }
    if (isPlainObject(value)) return value;
    return {};
  }

  private async fetchDocs(
    collection: string,
    where: NormalizedQuery["where"],
    options: {
      limit?: number;
      sort?: NormalizedSort;
      page?: { limit: number; offset: number };
      deterministic?: boolean;
    } = {},
  ): Promise<Record<string, unknown>[]> {
    const table = await this.table(collection);
    const params = this.params();
    const whereSql = compileWhere(where, this.dialect, params);

    const order: string[] = [];
    for (const { field, direction } of options.sort ?? []) {
      order.push(this.dialect.orderBy(field, direction, params));
    }
    if (order.length === 0 && options.deterministic) {
      order.push(`${this.dialect.quote("id")} ASC`);
    }

    let sql = `SELECT doc FROM ${table} WHERE ${whereSql}`;
    if (order.length > 0) sql += ` ORDER BY ${order.join(", ")}`;
    if (options.page) {
      sql += ` LIMIT ${options.page.limit} OFFSET ${options.page.offset}`;
    } else if (options.limit !== undefined) {
      sql += ` LIMIT ${options.limit}`;
    }

    const rows = await this.run(sql, params.values);
    return rows.map((row) => this.decode(row.doc));
  }

  private async countDocs(collection: string, where: NormalizedQuery["where"]): Promise<number> {
    const table = await this.table(collection);
    const params = this.params();
    const whereSql = compileWhere(where, this.dialect, params);
    const rows = await this.run(
      `SELECT COUNT(*) AS count FROM ${table} WHERE ${whereSql}`,
      params.values,
    );

    return Number(rows[0]?.count ?? 0);
  }

  private async list<T>(query: NormalizedQuery): Promise<AdapterResult<T>> {
    const total = await this.countDocs(query.entity.collection, query.where);
    const docs = await this.fetchDocs(query.entity.collection, query.where, {
      ...(query.sort ? { sort: query.sort } : {}),
      ...(query.page ? { page: query.page } : {}),
    });
    const items = docs.map((doc) => applySelect(doc, query.select));

    return { kind: "items", items: items as T[], total };
  }

  private async get<T>(query: NormalizedQuery): Promise<AdapterResult<T>> {
    const docs = await this.fetchDocs(query.entity.collection, query.where, {
      limit: 1,
      deterministic: true,
      ...(query.sort ? { sort: query.sort } : {}),
    });
    const doc = docs[0];

    return {
      kind: "item",
      item: doc ? (applySelect(doc, query.select) as T) : null,
    };
  }

  private async create<T>(query: NormalizedQuery): Promise<AdapterResult<T>> {
    if (query.data === undefined) {
      throw new RawLibError("VALIDATION_FAILED", "`create` requires `data`");
    }

    const data = query.data;
    const many = Array.isArray(data);
    const input: unknown[] = many ? data : [data];
    const idField = query.entity.idField;

    if (many && input.length === 0) {
      return { kind: "items", items: [] };
    }

    const docs = input.map((item) => {
      if (!isPlainObject(item)) {
        throw new RawLibError(
          "VALIDATION_FAILED",
          "`create` data must be an object or an array of objects",
        );
      }

      const doc = clone(item) as Record<string, unknown>;
      if (doc[idField] === undefined || doc[idField] === null || doc[idField] === "") {
        doc[idField] = randomUUID();
      }
      return doc;
    });

    const table = await this.table(query.entity.collection);
    const params = this.params();
    const values = docs
      .map((doc) => {
        const id = params.add(String(doc[idField]));
        const payload = this.dialect.jsonParam(doc, params);
        return `(${id}, ${payload})`;
      })
      .join(", ");

    await this.run(`INSERT INTO ${table} (id, doc) VALUES ${values}`, params.values);

    return many
      ? { kind: "items", items: docs as unknown as T[] }
      : { kind: "item", item: docs[0] as unknown as T };
  }

  private async update<T>(query: NormalizedQuery): Promise<AdapterResult<T>> {
    if (!isPlainObject(query.data)) {
      throw new RawLibError("VALIDATION_FAILED", "`update` data must be an object");
    }

    const table = await this.table(query.entity.collection);
    const params = this.params();
    const patch = preparePatch(query.data, query.entity.idField);
    // The merge expression comes first in the SQL text, so its parameters must
    // be collected before the WHERE clause (SQLite uses positional placeholders).
    const merge = this.dialect.merge("doc", patch, params);
    const where = compileWhere(query.where, this.dialect, params);
    const rows = await this.run(
      `UPDATE ${table} SET doc = ${merge} WHERE ${where} RETURNING id`,
      params.values,
    );

    if (rows.length === 0) return { kind: "ack", matched: 0 };

    return {
      kind: "ack",
      matched: rows.length,
      ...(rows[0]?.id === undefined || rows[0]?.id === null ? {} : { id: String(rows[0].id) }),
    };
  }

  private async delete<T>(query: NormalizedQuery): Promise<AdapterResult<T>> {
    const table = await this.table(query.entity.collection);
    const params = this.params();
    const where = compileWhere(query.where, this.dialect, params);
    const rows = await this.run(`DELETE FROM ${table} WHERE ${where} RETURNING id`, params.values);

    return {
      kind: "ack",
      matched: rows.length,
      ...(rows[0]?.id === undefined || rows[0]?.id === null ? {} : { id: String(rows[0].id) }),
    };
  }

  private async count<T>(query: NormalizedQuery): Promise<AdapterResult<T>> {
    const table = await this.table(query.entity.collection);
    const params = this.params();
    const where = compileWhere(query.where, this.dialect, params);
    const rows = await this.run(
      `SELECT COUNT(*) AS count FROM ${table} WHERE ${where}`,
      params.values,
    );

    return { kind: "count", count: Number(rows[0]?.count ?? 0) };
  }

  private async aggregate<T>(query: NormalizedQuery): Promise<AdapterResult<T>> {
    const rows = await this.fetchDocs(query.entity.collection, undefined);
    const source = (collection: string) => this.fetchDocs(collection, undefined);
    const items = await runPipeline(rows, query.pipeline ?? [], source);

    return { kind: "items", items: items as T[] };
  }
}

function preparePatch(data: Record<string, unknown>, idField: string): Record<string, unknown> {
  const patch: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(data)) {
    if (key === idField) continue;
    if (idField === "id" && (key === "_id" || key.startsWith("id.") || key.startsWith("_id."))) {
      continue;
    }
    if (value === undefined) continue;
    patch[key] = value;
  }

  return patch;
}
