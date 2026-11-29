import { Pool, type PoolConfig } from "pg";
import { RawLibError } from "../core/errors";
import { SqlAdapter, type SqlAdapterOptions } from "../sql/adapter";
import { postgresDialect } from "./dialect";

export type PostgresAdapterOptions = SqlAdapterOptions & {
  /** Connection string. Required unless `pool` is provided. */
  connectionString?: string;
  /** Reuse an existing pool. The adapter will not close it. */
  pool?: Pool;
  /** Schema that owns the document tables. Defaults to the connection's search path. */
  schema?: string;
  /** Options passed to a pool created by the adapter. */
  poolOptions?: PoolConfig;
};

export class PostgresAdapter extends SqlAdapter {
  private readonly pool: Pool;
  private readonly ownsPool: boolean;
  private readonly schema?: string;
  private closed = false;

  constructor(options: PostgresAdapterOptions = {}) {
    super(postgresDialect, options);

    if (options.pool) {
      this.pool = options.pool;
      this.ownsPool = false;
    } else {
      if (!options.connectionString) {
        throw new RawLibError(
          "VALIDATION_FAILED",
          "postgres() requires a `connectionString` or an existing `pool`",
        );
      }
      this.pool = new Pool({
        connectionString: options.connectionString,
        ...options.poolOptions,
      });
      this.ownsPool = true;
    }

    this.schema = options.schema;
  }

  async connect(): Promise<void> {
    await this.pool.query("SELECT 1");
  }

  protected tableName(collection: string): string {
    return this.schema ? `${this.schema}.${collection}` : collection;
  }

  protected async run(
    sql: string,
    params: unknown[],
  ): Promise<Record<string, unknown>[]> {
    const result = await this.pool.query(sql, params);
    return result.rows as Record<string, unknown>[];
  }

  async close(): Promise<void> {
    if (!this.ownsPool || this.closed) return;
    this.closed = true;
    await this.pool.end();
  }
}

export function postgres(options: PostgresAdapterOptions = {}): PostgresAdapter {
  return new PostgresAdapter(options);
}
