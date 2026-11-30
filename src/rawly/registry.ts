import { RawLibError } from "../core/errors";
import type { RawlyHandler, RawlyHandlerDefinition, RawlyHandlerEntry } from "./types";

export type ParsedTarget = {
  target: string;
  resource: string;
  operation: string;
};

const TARGET_PATTERN = /^([A-Za-z][A-Za-z0-9_.-]*):([A-Za-z][A-Za-z0-9_.-]*)$/;

export function parseTarget(target: string): ParsedTarget {
  if (typeof target !== "string" || target.length === 0) {
    throw new RawLibError("VALIDATION_FAILED", "`target` must be a non-empty string");
  }

  const match = TARGET_PATTERN.exec(target);
  if (!match) {
    throw new RawLibError(
      "VALIDATION_FAILED",
      `Invalid target \`${target}\`; expected \`Resource:operation\``,
    );
  }

  return {
    target,
    resource: match[1] as string,
    operation: match[2] as string,
  };
}

export function normalizeHandler<TInput, TOutput>(
  entry: RawlyHandlerEntry<TInput, TOutput>,
): RawlyHandlerDefinition<TInput, TOutput> {
  if (typeof entry === "function") {
    return { handler: entry as RawlyHandler<TInput, TOutput> };
  }

  if (!entry || typeof entry !== "object" || typeof entry.handler !== "function") {
    throw new RawLibError(
      "VALIDATION_FAILED",
      "A handler must be a function or `{ handler: function }`",
    );
  }

  return entry;
}

export class HandlerRegistry {
  private readonly handlers = new Map<string, RawlyHandlerDefinition>();

  constructor(handlers?: Record<string, RawlyHandlerEntry>) {
    for (const [target, entry] of Object.entries(handlers ?? {})) {
      this.define(target, entry);
    }
  }

  define(target: string, entry: RawlyHandlerEntry): this {
    parseTarget(target);

    if (this.handlers.has(target)) {
      throw new RawLibError(
        "VALIDATION_FAILED",
        `A handler is already registered for \`${target}\``,
      );
    }

    this.handlers.set(target, normalizeHandler(entry));
    return this;
  }

  get(target: string): RawlyHandlerDefinition | undefined {
    return this.handlers.get(target);
  }

  has(target: string): boolean {
    return this.handlers.has(target);
  }

  entries(): [string, RawlyHandlerDefinition][] {
    return [...this.handlers.entries()];
  }

  get size(): number {
    return this.handlers.size;
  }
}
