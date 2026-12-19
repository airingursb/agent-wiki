/**
 * Typed errors shared by the API, the CLI and the MCP server. Every error has
 * a stable code, a message for people and a hint that says what to do next.
 */
export const ERROR_STATUS = {
  invalid_argument: 400,
  unauthenticated: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  internal: 500,
} as const;

export type ErrorCode = keyof typeof ERROR_STATUS;

export interface ErrorBody {
  error: {
    code: ErrorCode;
    message: string;
    hint: string | null;
    details?: Record<string, unknown>;
  };
}

export class AwikiError extends Error {
  readonly code: ErrorCode;
  readonly hint: string | null;
  readonly details: Record<string, unknown> | undefined;

  constructor(
    code: ErrorCode,
    message: string,
    options: { hint?: string; details?: Record<string, unknown> } = {},
  ) {
    super(message);
    this.name = "AwikiError";
    this.code = code;
    this.hint = options.hint ?? null;
    this.details = options.details;
  }

  get status(): number {
    return ERROR_STATUS[this.code];
  }

  toJSON(): ErrorBody {
    const error: ErrorBody["error"] = { code: this.code, message: this.message, hint: this.hint };
    if (this.details) error.details = this.details;
    return { error };
  }
}

export function isAwikiError(value: unknown): value is AwikiError {
  return value instanceof AwikiError;
}

/** Converts anything thrown into an error body without leaking stack traces or internals. */
export function toErrorBody(value: unknown): ErrorBody {
  if (isAwikiError(value)) return value.toJSON();
  return { error: { code: "internal", message: "Internal error.", hint: null } };
}
