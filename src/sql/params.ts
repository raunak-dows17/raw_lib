export type ParamOptions = {
  placeholder(index: number): string;
  normalize?(value: unknown): unknown;
};

/**
 * Collects bound parameters in textual order. Postgres uses numbered placeholders
 * (`$1`), while SQLite uses positional `?`; both are handled by the same collector.
 */
export class SqlParams {
  readonly values: unknown[] = [];

  constructor(private readonly options: ParamOptions) {}

  add(value: unknown): string {
    const normalized = this.options.normalize ? this.options.normalize(value) : value;
    this.values.push(normalized);
    return this.options.placeholder(this.values.length);
  }
}
