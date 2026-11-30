import { DatabaseSync } from "node:sqlite";
import { valuesEqual } from "../core/utils";
import { SqlAdapter, type SqlAdapterOptions } from "../sql/adapter";
import { sqliteDialect } from "./dialect";

export type SqliteAdapterOptions = SqlAdapterOptions & {
  /** Database file. Defaults to an in-memory database. */
  filename?: string;
  /** Reuse an open database instead of creating one. The adapter will not close it. */
  database?: DatabaseSync;
};

export class SqliteAdapter extends SqlAdapter {
  private readonly database: DatabaseSync;
  private readonly ownsDatabase: boolean;
  private closed = false;

  constructor(options: SqliteAdapterOptions = {}) {
    super(sqliteDialect, options);

    if (options.database) {
      this.database = options.database;
      this.ownsDatabase = false;
    } else {
      this.database = new DatabaseSync(options.filename ?? ":memory:");
      this.ownsDatabase = true;
    }

    this.database.function("raw_lib_lower", (value) =>
      typeof value === "string" ? value.toLowerCase() : value,
    );
    this.database.function("raw_lib_json_equal", (left, right) => {
      try {
        return valuesEqual(JSON.parse(String(left)), JSON.parse(String(right))) ? 1 : 0;
      } catch {
        return 0;
      }
    });
  }

  protected async run(sql: string, params: unknown[]): Promise<Record<string, unknown>[]> {
    const statement = this.database.prepare(sql);
    const returnsRows = /^\s*select\b/i.test(sql) || /\breturning\b/i.test(sql);

    if (returnsRows) {
      return statement.all(...(params as never[])) as Record<string, unknown>[];
    }

    statement.run(...(params as never[]));
    return [];
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.ownsDatabase) this.database.close();
  }
}

export function sqlite(options: SqliteAdapterOptions = {}): SqliteAdapter {
  return new SqliteAdapter(options);
}
