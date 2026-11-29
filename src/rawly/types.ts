import type { DataAgent } from "../agent/types";
import type { Auth, PublicSession, PublicUser } from "../auth/types";
import type { RawQl } from "../core/engine/engine";
import type { RawLibErrorShape } from "../core/errors";
import type { StandardSchema } from "../val/types";

export type IntentKind = "read" | "write" | "action" | "stream";

/**
 * A declarative request. The client says what it needs; the server decides how to
 * resolve it through a registered handler.
 */
export type Intent = {
  kind: IntentKind;
  /** `Resource:operation`, for example `User:me` or `Orders:list`. */
  target: string;
  input?: unknown;
  /** Stable key used in the snapshot. Defaults to the target. */
  key?: string;
  /** Reserved for a future dependency-aware scheduler. */
  dependsOn?: string[];
};

export type IntentSuccess<T = unknown> = { ok: true; data: T };
export type IntentFailure = { ok: false; error: RawLibErrorShape };
export type IntentResult<T = unknown> = IntentSuccess<T> | IntentFailure;

export type SnapshotMeta = {
  tookMs: number;
  /** Number of unique handlers that actually ran. */
  executed: number;
  /** Number of intents collapsed into an existing execution. */
  deduped: number;
};

export type Snapshot<R extends RawlyRegistry = RawlyRegistry> = {
  results: { [K in keyof R]?: IntentResult<R[K]["output"]> } & Record<string, IntentResult>;
  meta: SnapshotMeta;
};

export type RawlyRegistry = Record<string, { input?: unknown; output: unknown }>;

export type RawlyRequest = {
  headers?: Headers | Record<string, string | string[] | undefined>;
  cookies?: Record<string, string | undefined>;
  ip?: string;
};

export type RawlyTokens = {
  accessToken: string;
  refreshToken: string;
  accessExpiresAt: string;
};

export type RawlyContext = {
  db: RawQl;
  auth?: Auth;
  agent?: DataAgent;
  user?: PublicUser;
  session?: PublicSession;
  /** Fresh tokens when the context refreshed an expired access token. */
  tokens?: RawlyTokens;
  request?: RawlyRequest;
  services: Record<string, unknown>;
  signal: AbortSignal;
};

export type RawlyContextInput = {
  accessToken?: string;
  refreshToken?: string;
  device?: { deviceId: string; userAgent?: string; ip?: string };
  request?: RawlyRequest;
  user?: PublicUser;
  session?: PublicSession;
  services?: Record<string, unknown>;
  signal?: AbortSignal;
  /** Throw `UNAUTHORIZED` when no session can be resolved. */
  required?: boolean;
};

export type RawlyHandler<TInput = any, TOutput = any> = (
  context: RawlyContext,
  input: TInput,
) => Promise<TOutput> | TOutput;

export type RawlyHandlerDefinition<TInput = any, TOutput = any> = {
  handler: RawlyHandler<TInput, TOutput>;
  /** Reject intents whose `kind` does not match. */
  kind?: IntentKind;
  /** Any Standard Schema implementation (RawVal, zod, valibot, ...). */
  input?: StandardSchema<TInput>;
  description?: string;
};

export type RawlyHandlerEntry<TInput = any, TOutput = any> =
  | RawlyHandler<TInput, TOutput>
  | RawlyHandlerDefinition<TInput, TOutput>;

export type RawlyAuthorize = (
  intent: Intent,
  context: RawlyContext,
) => boolean | Promise<boolean>;

export type RawlyConfig = {
  db: RawQl;
  auth?: Auth;
  agent?: DataAgent;
  handlers?: Record<string, RawlyHandlerEntry>;
  services?: Record<string, unknown>;
  authorize?: RawlyAuthorize;
  /** Per-intent timeout. Defaults to 10 seconds. */
  timeoutMs?: number;
  /** Maximum intents in one snapshot. Defaults to 32. */
  maxBatch?: number;
  onError?: (error: unknown, intent: Intent, context: RawlyContext) => void;
};
