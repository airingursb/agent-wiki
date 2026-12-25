/**
 * Typed errors shared by the API, the CLI and the MCP server. Every error has
 * a stable code, a message for people, a hint, and the next commands to run.
 * The full table lives in docs/errors.md; api/openapi.yaml lists the same codes.
 */
export const ERROR_STATUS = {
  invalid_argument: 400,
  unauthenticated: 401,
  forbidden: 403,
  not_found: 404,
  gone: 410,
  conflict: 409,
  payload_too_large: 413,
  idempotency_key_reused: 422,
  rate_limited: 429,
  unavailable: 503,
  internal: 500,
  /**
   * Raised only by the CLI itself (`awiki server verify`, §18.3), never sent
   * over HTTP. 500 so a client that doesn't know the code falls back to
   * `internal` (docs/errors.md §1), which is what verify used before.
   */
  verify_failed: 500,
} as const;

export type ErrorCode = keyof typeof ERROR_STATUS;

/** Whether retrying the same request (same idempotency key) is safe and may succeed. */
export const ERROR_RETRYABLE: Record<ErrorCode, boolean> = {
  invalid_argument: false,
  unauthenticated: false,
  forbidden: false,
  not_found: false,
  gone: false,
  conflict: false,
  payload_too_large: false,
  idempotency_key_reused: false,
  rate_limited: true,
  unavailable: true,
  internal: false,
  verify_failed: false,
};

/** CLI exit code for each error code (docs/errors.md §3). */
export const ERROR_EXIT: Record<ErrorCode, number> = {
  invalid_argument: 2,
  unauthenticated: 3,
  forbidden: 4,
  not_found: 5,
  gone: 5,
  conflict: 6,
  payload_too_large: 2,
  idempotency_key_reused: 2,
  rate_limited: 7,
  unavailable: 7,
  internal: 1,
  verify_failed: 9,
};

/** Exit code for `watch` / `review wait` timing out with nothing to report. */
export const EXIT_WAIT_TIMEOUT = 8;

export interface ErrorBody {
  error: {
    code: ErrorCode;
    message: string;
    hint: string | null;
    next: string[];
    details?: Record<string, unknown>;
    /** Same as the `X-Request-Id` header; null for errors raised locally (e.g. CLI argument errors). */
    request_id: string | null;
    retryable: boolean;
  };
}

export interface AwikiErrorOptions {
  hint?: string;
  /** Commands to copy, placeholders filled in. Agents read this first. */
  next?: string[];
  details?: Record<string, unknown>;
  /** Defaults to `ERROR_RETRYABLE[code]`. */
  retryable?: boolean;
}

export class AwikiError extends Error {
  readonly code: ErrorCode;
  readonly hint: string | null;
  readonly next: string[];
  readonly details: Record<string, unknown> | undefined;
  readonly retryable: boolean;

  constructor(code: ErrorCode, message: string, options: AwikiErrorOptions = {}) {
    super(message);
    this.name = "AwikiError";
    this.code = code;
    this.hint = options.hint ?? null;
    this.next = options.next ?? [];
    this.details = options.details;
    this.retryable = options.retryable ?? ERROR_RETRYABLE[code];
  }

  get status(): number {
    return ERROR_STATUS[this.code];
  }

  get exitCode(): number {
    return ERROR_EXIT[this.code];
  }

  /** The wire body. `requestId` is the `X-Request-Id` of the request that failed, if any. */
  toBody(requestId: string | null = null): ErrorBody {
    const error: ErrorBody["error"] = {
      code: this.code,
      message: this.message,
      hint: this.hint,
      next: this.next,
      request_id: requestId,
      retryable: this.retryable,
    };
    if (this.details) error.details = this.details;
    return { error };
  }

  /** For `JSON.stringify`, which passes a key, not a request id; so no request id here. */
  toJSON(): ErrorBody {
    return this.toBody(null);
  }
}

export function isAwikiError(value: unknown): value is AwikiError {
  return value instanceof AwikiError;
}

/** Converts anything thrown into an error body without leaking stack traces or internals. */
export function toErrorBody(value: unknown, requestId: string | null = null): ErrorBody {
  if (isAwikiError(value)) return value.toBody(requestId);
  return new AwikiError("internal", "Internal error.").toBody(requestId);
}
