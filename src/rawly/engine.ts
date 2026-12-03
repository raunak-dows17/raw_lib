import { RawLibError, toRawLibError } from "../core/errors";
import { isUnsafeKey, setOwn } from "../core/utils";
import { deviceFromRequest } from "./context";
import { HandlerRegistry, parseTarget } from "./registry";
import type {
  Intent,
  IntentKind,
  IntentResult,
  RawlyConfig,
  RawlyContext,
  RawlyContextInput,
  RawlyHandlerEntry,
  Snapshot,
} from "./types";

const KINDS = new Set<IntentKind>(["read", "write", "action", "stream"]);

export class Rawly {
  readonly db: RawlyConfig["db"];
  readonly auth: RawlyConfig["auth"];
  readonly agent: RawlyConfig["agent"];

  private readonly registry: HandlerRegistry;
  private readonly services: Record<string, unknown>;
  private readonly authorize?: RawlyConfig["authorize"];
  private readonly timeoutMs: number;
  private readonly maxBatch: number;
  private readonly onError?: RawlyConfig["onError"];

  constructor(config: RawlyConfig) {
    if (!config?.db) {
      throw new RawLibError("VALIDATION_FAILED", "`db` is required");
    }

    this.db = config.db;
    this.auth = config.auth;
    this.agent = config.agent;
    this.registry = new HandlerRegistry(config.handlers);
    this.services = { ...(config.services ?? {}) };
    this.authorize = config.authorize;
    this.timeoutMs = config.timeoutMs ?? 10_000;
    this.maxBatch = config.maxBatch ?? 32;
    this.onError = config.onError;
  }

  define(target: string, entry: RawlyHandlerEntry): this {
    this.registry.define(target, entry);
    return this;
  }

  /**
   * Resolve an auth session and build the context handed to handlers. Access
   * tokens are tried first; an expired or missing access token is exchanged for
   * a refresh token when one is available.
   */
  async context(input: RawlyContextInput = {}): Promise<RawlyContext> {
    const request = input.request;
    const device = input.device ?? deviceFromRequest(request);

    let user = input.user;
    let session = input.session;
    let tokens: RawlyContext["tokens"];

    if (!user && this.auth) {
      if (input.accessToken) {
        const verified = await this.auth.verify({ accessToken: input.accessToken, device });
        if (verified.ok) {
          user = verified.data.user;
          session = verified.data.session;
        }
      }

      if (!user && input.refreshToken) {
        const refreshed = await this.auth.refresh({ refreshToken: input.refreshToken, device });
        if (refreshed.ok) {
          user = refreshed.data.user;
          session = refreshed.data.session;
          tokens = {
            accessToken: refreshed.data.accessToken,
            refreshToken: refreshed.data.refreshToken,
            accessExpiresAt: refreshed.data.accessExpiresAt,
          };
        }
      }
    }

    if (input.required && !user) {
      throw new RawLibError("UNAUTHORIZED", "Sign in to continue");
    }

    return {
      db: this.db,
      ...(this.auth ? { auth: this.auth } : {}),
      ...(this.agent ? { agent: this.agent } : {}),
      ...(user ? { user } : {}),
      ...(session ? { session } : {}),
      ...(tokens ? { tokens } : {}),
      ...(request ? { request } : {}),
      services: { ...this.services, ...(input.services ?? {}) },
      signal: input.signal ?? new AbortController().signal,
    };
  }

  /** Resolve a context, then execute the intents. */
  async run(intents: Intent[], input: RawlyContextInput = {}): Promise<Snapshot> {
    const context = await this.context(input);
    return this.execute(intents, context);
  }

  /**
   * Execute a batch of intents. Duplicate intents share one handler execution,
   * and a failing intent never fails the rest of the snapshot.
   */
  async execute(intents: Intent[], context: RawlyContext): Promise<Snapshot> {
    const startedAt = Date.now();

    if (!Array.isArray(intents) || intents.length === 0) {
      throw new RawLibError("VALIDATION_FAILED", "`intents` must be a non-empty array");
    }

    if (intents.length > this.maxBatch) {
      throw new RawLibError(
        "VALIDATION_FAILED",
        `A snapshot may contain at most ${this.maxBatch} intents`,
      );
    }

    const keys = assignKeys(intents);
    const pending = new Map<string, Promise<IntentResult>>();
    let deduped = 0;

    const promises = intents.map((intent, index) => {
      const dedupe = dedupeKey(intent);
      let result = pending.get(dedupe);

      if (result) {
        deduped += 1;
      } else {
        result = this.executeIntent(intent, context);
        pending.set(dedupe, result);
      }

      return result.then((value) => ({ key: keys[index] as string, value }));
    });

    const settled = await Promise.all(promises);
    const results: Record<string, IntentResult> = {};

    for (const { key, value } of settled) {
      setOwn(results, key, value);
    }

    return {
      results,
      meta: {
        tookMs: Date.now() - startedAt,
        executed: pending.size,
        deduped,
      },
    };
  }

  private async executeIntent(intent: Intent, context: RawlyContext): Promise<IntentResult> {
    try {
      if (!intent || typeof intent !== "object") {
        throw new RawLibError("VALIDATION_FAILED", "An intent must be an object");
      }

      if (!KINDS.has(intent.kind)) {
        throw new RawLibError(
          "VALIDATION_FAILED",
          `Unsupported intent kind: ${String(intent.kind)}`,
        );
      }

      parseTarget(intent.target);

      const definition = this.registry.get(intent.target);
      if (!definition) {
        throw new RawLibError(
          "UNKNOWN_INTENT",
          `No handler is registered for \`${intent.target}\``,
        );
      }

      if (definition.kind && definition.kind !== intent.kind) {
        throw new RawLibError(
          "VALIDATION_FAILED",
          `\`${intent.target}\` expects a ${definition.kind} intent`,
        );
      }

      let input = intent.input;

      if (definition.input) {
        const validation = await definition.input["~standard"].validate(input);
        if (validation.issues) {
          throw new RawLibError("VALIDATION_FAILED", "Intent input is invalid", validation.issues);
        }
        input = validation.value;
      }

      if (this.authorize && !(await this.authorize(intent, context))) {
        throw new RawLibError("FORBIDDEN", `Not allowed to run \`${intent.target}\``);
      }

      const controller = new AbortController();
      const onAbort = () => controller.abort();
      context.signal.addEventListener("abort", onAbort, { once: true });
      const intentContext: RawlyContext = { ...context, signal: controller.signal };

      try {
        const invocation = Promise.resolve().then(() => definition.handler(intentContext, input));
        const data = await this.withTimeout(invocation, intent, controller);
        return { ok: true, data };
      } finally {
        context.signal.removeEventListener("abort", onAbort);
      }
    } catch (error) {
      const normalized = toRawLibError(error, "INTERNAL_ERROR");
      this.onError?.(error, intent, context);
      return { ok: false, error: normalized.toJSON() };
    }
  }

  private async withTimeout<T>(
    promise: Promise<T>,
    intent: Intent,
    controller: AbortController,
  ): Promise<T> {
    if (!Number.isFinite(this.timeoutMs) || this.timeoutMs <= 0) return promise;

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(
          new RawLibError(
            "TIMEOUT",
            `Intent \`${intent.target}\` timed out after ${this.timeoutMs}ms`,
          ),
        );
      }, this.timeoutMs);
    });

    try {
      return await Promise.race([promise, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

export function createRawly(config: RawlyConfig): Rawly {
  return new Rawly(config);
}

function assignKeys(intents: Intent[]): string[] {
  const used = new Set<string>();
  const keys: string[] = [];

  intents.forEach((intent, index) => {
    if (!intent || typeof intent !== "object") {
      throw new RawLibError("VALIDATION_FAILED", "An intent must be an object");
    }

    if (intent.key !== undefined) {
      if (typeof intent.key !== "string" || intent.key.length === 0) {
        throw new RawLibError("VALIDATION_FAILED", "`intent.key` must be a non-empty string");
      }
      if (isUnsafeKey(intent.key)) {
        throw new RawLibError(
          "VALIDATION_FAILED",
          `\`intent.key\` cannot be a reserved key: \`${intent.key}\``,
        );
      }
      if (used.has(intent.key)) {
        throw new RawLibError("VALIDATION_FAILED", `Duplicate intent key: ${intent.key}`);
      }
      used.add(intent.key);
      keys.push(intent.key);
      return;
    }

    const base =
      typeof intent.target === "string" && intent.target ? intent.target : `intent#${index}`;
    let key = base;
    if (used.has(key)) key = `${base}#${index}`;
    while (used.has(key)) key = `${key}#${index}`;

    used.add(key);
    keys.push(key);
  });

  return keys;
}

function dedupeKey(intent: Intent): string {
  return `${intent.kind}|${intent.target}|${stableStringify(intent.input)}`;
}

function stableStringify(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null || typeof value !== "object") return JSON.stringify(value);

  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }

  const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) =>
    left.localeCompare(right),
  );

  return `{${entries
    .map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`)
    .join(",")}}`;
}
