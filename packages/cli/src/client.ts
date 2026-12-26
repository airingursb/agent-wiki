import { randomUUID } from "node:crypto";
import { API_PREFIX, AwikiError, ERROR_STATUS, type ErrorBody, type ErrorCode } from "@awiki/core";

/** Delays before each retry (§10.7); jittered by ±20 %. */
export const RETRY_DELAYS_MS = [500, 2000, 5000] as const;
export const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_RETRY_AFTER_MS = 30_000;
const RETRY_STATUSES = new Set([429, 502, 503, 504]);

export type Fetch = (input: string, init: RequestInit) => Promise<Response>;

export interface ClientOptions {
  server: string;
  token: string | null;
  fetch: Fetch;
  userAgent: string;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  random?: () => number;
}

export interface RequestOptions {
  query?: Record<string, string | number | undefined>;
  body?: unknown;
  /** A non-JSON body (an image), sent as-is with its type. */
  raw?: { data: Uint8Array; type: string };
  /** Instead of the client's own limit, for large files. */
  timeoutMs?: number;
  /** Send an `Idempotency-Key`, reused across retries. Only for routes that take one. */
  idempotent?: boolean;
}

export interface ApiResponse<T> {
  status: number;
  body: T;
  requestId: string | null;
  replayed: boolean;
}

/** An error the server returned, carrying its request id so people can quote it. */
export class ApiError extends AwikiError {
  readonly requestId: string | null;
  readonly httpStatus: number;

  constructor(body: ErrorBody["error"], httpStatus: number, requestId: string | null) {
    const code: ErrorCode = body.code in ERROR_STATUS ? body.code : "internal";
    const options: ConstructorParameters<typeof AwikiError>[2] = {
      next: Array.isArray(body.next) ? body.next : [],
      retryable: body.retryable === true,
    };
    if (body.hint) options.hint = body.hint;
    if (body.details) options.details = body.details;
    super(code, body.message || `Request failed with HTTP ${httpStatus}.`, options);
    this.requestId = requestId ?? body.request_id ?? null;
    this.httpStatus = httpStatus;
  }

  override toJSON(): ErrorBody {
    return this.toBody(this.requestId);
  }
}

/**
 * The typed HTTP client the CLI uses (and MCP will share). Retries network
 * errors, errors marked `retryable`, and 429 and 502–504 without one of our errors, always with the
 * same idempotency key, so a retried publish can never create two versions.
 */
export class ApiClient {
  readonly server: string;
  private readonly options: ClientOptions;

  constructor(options: ClientOptions) {
    this.server = options.server;
    this.options = options;
  }

  /** Unlock tokens for password pages, sent as `X-Awiki-Unlock` (see unlocks.ts). */
  unlockTokens: string[] = [];

  get hasToken(): boolean {
    return this.options.token !== null;
  }

  async request<T>(
    method: string,
    path: string,
    req: RequestOptions = {},
  ): Promise<ApiResponse<T>> {
    return parseOk<T>(await this.send(method, path, req));
  }

  /** For routes that answer with a body that isn't JSON (`/content`): the raw response. */
  async requestRaw(method: string, path: string, req: RequestOptions = {}): Promise<Response> {
    return this.send(method, path, req);
  }

  private async send(method: string, path: string, req: RequestOptions): Promise<Response> {
    const url = this.url(path, req.query);
    const headers: Record<string, string> = {
      accept: "application/json",
      "user-agent": this.options.userAgent,
    };
    if (this.options.token) headers.authorization = `Bearer ${this.options.token}`;
    if (this.unlockTokens.length) headers["x-awiki-unlock"] = this.unlockTokens.join(",");
    if (req.body !== undefined) headers["content-type"] = "application/json";
    if (req.raw) headers["content-type"] = req.raw.type;
    if (req.idempotent) headers["idempotency-key"] = randomUUID();
    const init: RequestInit = { method, headers };
    if (req.body !== undefined) init.body = JSON.stringify(req.body);
    if (req.raw) init.body = req.raw.data as Uint8Array<ArrayBuffer>;

    const sleep = this.options.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
    const random = this.options.random ?? Math.random;
    for (let attempt = 0; ; attempt++) {
      const delay = RETRY_DELAYS_MS[attempt];
      let res: Response;
      try {
        res = await this.fetchWithTimeout(url, init, req.timeoutMs);
      } catch (err) {
        if (delay === undefined) throw unreachable(this.server, err);
        await sleep(jitter(delay, random));
        continue;
      }
      if (res.ok) return res;
      const error = await parseError(res);
      // An awiki error says for itself; for others (a proxy's page) the status decides.
      if (!error.retryable || delay === undefined) throw error;
      await sleep(Math.max(jitter(delay, random), retryAfterMs(res)));
    }
  }

  private url(path: string, query: RequestOptions["query"]): string {
    const url = new URL(`${API_PREFIX}${path}`, this.server);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    return url.toString();
  }

  private async fetchWithTimeout(
    url: string,
    init: RequestInit,
    timeoutMs = this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  ): Promise<Response> {
    const signal = AbortSignal.timeout(timeoutMs);
    return this.options.fetch(url, { ...init, signal });
  }
}

function jitter(ms: number, random: () => number): number {
  return Math.round(ms * (0.8 + random() * 0.4));
}

function retryAfterMs(res: Response): number {
  const value = res.headers.get("retry-after");
  if (!value) return 0;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.min(Math.max(seconds, 0) * 1000, MAX_RETRY_AFTER_MS);
  const date = Date.parse(value);
  return Number.isNaN(date) ? 0 : Math.min(Math.max(date - Date.now(), 0), MAX_RETRY_AFTER_MS);
}

async function parseOk<T>(res: Response): Promise<ApiResponse<T>> {
  const text = await res.text();
  let body: unknown = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      throw new AwikiError(
        "internal",
        `The server sent a response that is not JSON (HTTP ${res.status}).`,
      );
    }
  }
  return {
    status: res.status,
    body: body as T,
    requestId: res.headers.get("x-request-id"),
    replayed: res.headers.get("idempotent-replayed") === "true",
  };
}

async function parseError(res: Response): Promise<ApiError> {
  const requestId = res.headers.get("x-request-id");
  let body: Partial<ErrorBody> | null = null;
  try {
    body = (await res.json()) as Partial<ErrorBody>;
  } catch {
    body = null;
  }
  const error = body?.error;
  if (error && typeof error.code === "string" && typeof error.message === "string") {
    return new ApiError(error, res.status, requestId);
  }
  return new ApiError(
    {
      code: codeForStatus(res.status),
      message: `The server answered HTTP ${res.status} without an error body.`,
      hint: null,
      next: [],
      request_id: requestId,
      retryable: RETRY_STATUSES.has(res.status),
    },
    res.status,
    requestId,
  );
}

function codeForStatus(status: number): ErrorCode {
  for (const [code, value] of Object.entries(ERROR_STATUS)) {
    if (value === status) return code as ErrorCode;
  }
  return status >= 500 ? "unavailable" : "invalid_argument";
}

function unreachable(server: string, err: unknown): AwikiError {
  const reason = err instanceof Error ? err.message : String(err);
  return new AwikiError("unavailable", `Could not reach ${server}: ${reason}`, {
    hint: "Check the server URL and your network, then retry.",
    retryable: true,
  });
}
