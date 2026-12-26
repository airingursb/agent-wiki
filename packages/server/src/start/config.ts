/**
 * `awiki server` configuration (§18.2). Precedence: flags > env (`AWIKI_*`) >
 * config file (`--config awiki.toml`) > defaults. Pure: the caller passes
 * flags, env and the file's text, so tests need no process state.
 */
import { resolve } from "node:path";
import { DEFAULT_PORT } from "@awiki/core";
import { parseS3Url, type S3Options } from "../blobs/s3.js";
import type { EmbeddingsConfig } from "../search/embedder.js";
import { parseToml, type TomlValue } from "./toml.js";

export interface StartConfig {
  dataDir: string;
  publicUrl: string;
  contentUrl: string;
  /** `postgres://…`, or null for SQLite at `<dataDir>/awiki.sqlite`. */
  databaseUrl: string | null;
  /** Direct or session-mode URL for migrations (D29). */
  databaseDirectUrl: string | null;
  /** Postgres schema for the awiki tables (D29). */
  databaseSchema: string;
  /** PEM of the database server's CA (`AWIKI_DATABASE_CA`, env only): TLS verified against it. */
  databaseCa: string | null;
  /** `<dataDir>/blobs` unless `blobs = disk:<dir>`; unused when `s3` is set. */
  blobsDir: string;
  /** `blobs = s3://bucket/prefix?endpoint=…&region=…` (§6.2, D29), credentials from env. */
  s3: Omit<S3Options, "fetch" | "now" | "timeoutMs"> | null;
  contentExternal: "https" | "none";
  /** Ports to listen on: the explicit ports of the URLs, else 7420 and 7421. */
  port: number;
  contentPort: number;
  /** Interface to bind. Default 127.0.0.1; `0.0.0.0` in containers. */
  host: string;
  bootstrapAdmin: string | null;
  /** Reverse proxies that append to X-Forwarded-For (0: trust none). */
  trustProxy: number;
  /** `embeddings`: null when semantic search is off (D41). */
  embeddings: EmbeddingsConfig | null;
  /**
   * How long shutdown waits for running jobs before handing them back to the
   * queue. Below the usual stop grace periods (Docker 10 s), so the hand-back
   * happens before the process is killed.
   */
  jobShutdownMs: number;
  /** `chromium`: a path, `off`, or null to look for one (§14.7). */
  chromium: string | null;
  /** Chromium's own sandbox; off only where the container forbids it. */
  chromiumSandbox: boolean;
}

/** Default `job_shutdown_ms`: under Docker's 10 s stop timeout, with room for the rest of shutdown. */
export const DEFAULT_JOB_SHUTDOWN_MS = 8000;

/** Flags as `awiki server` parses them (all optional strings). */
export interface StartFlags {
  data?: string;
  config?: string;
  port?: string;
  contentPort?: string;
  host?: string;
  publicUrl?: string;
  contentUrl?: string;
  databaseUrl?: string;
  bootstrapAdmin?: string;
  blobs?: string;
  trustProxy?: string;
}

/** file key / env name for each setting. */
const KEYS = {
  dataDir: ["data_dir", "AWIKI_DATA"],
  publicUrl: ["public_url", "AWIKI_PUBLIC_URL"],
  contentUrl: ["content_url", "AWIKI_CONTENT_URL"],
  databaseUrl: ["database_url", "AWIKI_DATABASE_URL"],
  databaseDirectUrl: ["database_direct_url", "AWIKI_DATABASE_DIRECT_URL"],
  databaseSchema: ["database_schema", "AWIKI_DATABASE_SCHEMA"],
  blobs: ["blobs", "AWIKI_BLOBS"],
  trustProxy: ["trust_proxy", "AWIKI_TRUST_PROXY"],
  contentExternal: ["content.external", "AWIKI_CONTENT_EXTERNAL"],
  port: ["port", "AWIKI_PORT"],
  contentPort: ["content_port", "AWIKI_CONTENT_PORT"],
  host: ["host", "AWIKI_HOST"],
  bootstrapAdmin: ["bootstrap_admin", "AWIKI_BOOTSTRAP_ADMIN"],
  embeddings: ["embeddings", "AWIKI_EMBEDDINGS"],
  embeddingsDims: ["embeddings_dims", "AWIKI_EMBEDDINGS_DIMS"],
  embeddingsMin: ["embeddings_min", "AWIKI_EMBEDDINGS_MIN"],
  jobShutdownMs: ["job_shutdown_ms", "AWIKI_JOB_SHUTDOWN_MS"],
  chromium: ["chromium", "AWIKI_CHROMIUM"],
  chromiumSandbox: ["chromium_sandbox", "AWIKI_CHROMIUM_SANDBOX"],
} as const;

/** Keys of §18.2 this release reads; others are accepted so later configs still load. */
const FUTURE_KEYS = /^(signup|limits\.|content\.)/;

export class ConfigError extends Error {}

export function loadStartConfig(o: {
  flags: StartFlags;
  env: Record<string, string | undefined>;
  /** Text of the `--config` file, already read. */
  file?: string;
  cwd: string;
}): { config: StartConfig; warnings: string[] } {
  const warnings: string[] = [];
  const file: Record<string, TomlValue> = o.file !== undefined ? parseToml(o.file) : {};
  const known = new Set<string>(Object.values(KEYS).map(([k]) => k));
  for (const k of Object.keys(file)) {
    if (!known.has(k) && !FUTURE_KEYS.test(k))
      warnings.push(`awiki.toml: unknown key ${k} (ignored)`);
  }
  const flagFor: Partial<Record<keyof typeof KEYS, string | undefined>> = {
    dataDir: o.flags.data,
    publicUrl: o.flags.publicUrl,
    contentUrl: o.flags.contentUrl,
    databaseUrl: o.flags.databaseUrl,
    port: o.flags.port,
    contentPort: o.flags.contentPort,
    host: o.flags.host,
    bootstrapAdmin: o.flags.bootstrapAdmin,
    blobs: o.flags.blobs,
    trustProxy: o.flags.trustProxy,
  };
  const get = (name: keyof typeof KEYS): string | undefined => {
    const [fileKey, envKey] = KEYS[name];
    const flag = flagFor[name];
    if (flag !== undefined) return flag;
    const env = o.env[envKey];
    if (env !== undefined && env !== "") return env;
    const v = file[fileKey];
    return v === undefined ? undefined : String(v);
  };

  const dataDir = resolve(o.cwd, get("dataDir") ?? "awiki-data");
  const port = parsePort(get("port"), "port");
  const contentPortRaw = parsePort(get("contentPort"), "content_port");
  const publicUrl = parseUrl(
    get("publicUrl") ?? `http://localhost:${port ?? DEFAULT_PORT}`,
    "public_url",
  );
  const defaultContentPort = contentPortRaw ?? (port ?? DEFAULT_PORT) + 1;
  const contentUrl = parseUrl(
    get("contentUrl") ?? `http://127.0.0.1:${defaultContentPort}`,
    "content_url",
  );

  const databaseUrl = get("databaseUrl") ?? null;
  if (databaseUrl !== null && !/^postgres(ql)?:\/\//.test(databaseUrl)) {
    throw new ConfigError(
      "database_url must be a postgres:// URL (leave it unset for SQLite in the data directory).",
    );
  }
  const blobs = get("blobs");
  let blobsDir = resolve(dataDir, "blobs");
  let s3: StartConfig["s3"] = null;
  if (blobs !== undefined) {
    if (blobs.startsWith("s3://")) {
      try {
        s3 = parseS3Url(blobs, o.env);
      } catch (err) {
        throw new ConfigError((err as Error).message);
      }
    } else if (blobs.startsWith("disk:")) {
      blobsDir = resolve(o.cwd, blobs.slice("disk:".length));
    } else {
      throw new ConfigError(
        `blobs = ${blobs}: expected disk:<dir> or s3://bucket/prefix?endpoint=…`,
      );
    }
  }
  const contentExternal = get("contentExternal") ?? "https";
  if (contentExternal !== "https" && contentExternal !== "none") {
    throw new ConfigError("content.external must be https or none.");
  }

  const trustRaw = get("trustProxy") ?? "0";
  const trustProxy = Number(trustRaw);
  if (!Number.isInteger(trustProxy) || trustProxy < 0 || trustProxy > 10) {
    throw new ConfigError(
      "trust_proxy must be the number of proxies in front of the server (0–10).",
    );
  }
  const jobShutdownMs = Number(get("jobShutdownMs") ?? DEFAULT_JOB_SHUTDOWN_MS);
  if (!Number.isInteger(jobShutdownMs) || jobShutdownMs < 0 || jobShutdownMs > 600_000) {
    throw new ConfigError(
      "job_shutdown_ms must be whole milliseconds from 0 to 600000; keep it below the platform's stop timeout.",
    );
  }
  const sandbox = get("chromiumSandbox") ?? "on";
  if (sandbox !== "on" && sandbox !== "off")
    throw new ConfigError("chromium_sandbox must be on or off.");
  const finalPort = port ?? urlPort(publicUrl) ?? DEFAULT_PORT;
  const finalContentPort = contentPortRaw ?? urlPort(contentUrl) ?? (port ?? DEFAULT_PORT) + 1;
  // One port for both origins (container hosts): requests are told apart by Host,
  // so the two URLs need different host names.
  if (
    finalPort !== 0 &&
    finalPort === finalContentPort &&
    new URL(publicUrl).hostname === new URL(contentUrl).hostname
  ) {
    throw new ConfigError(
      "port and content_port are the same, so public_url and content_url need different host names (requests are routed by Host).",
    );
  }
  return {
    config: {
      dataDir,
      publicUrl,
      contentUrl,
      databaseUrl,
      databaseDirectUrl: get("databaseDirectUrl") ?? null,
      databaseSchema: get("databaseSchema") ?? "awiki",
      databaseCa: o.env.AWIKI_DATABASE_CA?.trim() ? o.env.AWIKI_DATABASE_CA : null,
      blobsDir,
      s3,
      contentExternal,
      port: finalPort,
      contentPort: finalContentPort,
      host: get("host") ?? "127.0.0.1",
      bootstrapAdmin: get("bootstrapAdmin") ?? null,
      trustProxy,
      embeddings: parseEmbeddings(
        get("embeddings"),
        get("embeddingsDims"),
        get("embeddingsMin"),
        o.env.AWIKI_EMBEDDINGS_KEY,
      ),
      jobShutdownMs,
      chromium: get("chromium") ?? null,
      chromiumSandbox: sandbox === "on",
    },
    warnings,
  };
}

const PROVIDER =
  /^openai-compatible:(https?:\/\/(?:[^/:\s@[]+|\[[0-9a-f:]+\])(?::\d+)?(?:\/[^:\s]*)?):(\S+)$/i;

function parseEmbeddings(
  raw: string | undefined,
  dimsRaw: string | undefined,
  minRaw: string | undefined,
  key: string | undefined,
): EmbeddingsConfig | null {
  if (raw === undefined || raw === "none") return null;
  const m = PROVIDER.exec(raw);
  if (!m) {
    throw new ConfigError(
      "embeddings must be none or openai-compatible:<base url>:<model>, like openai-compatible:http://localhost:11434/v1:nomic-embed-text (the key goes in AWIKI_EMBEDDINGS_KEY).",
    );
  }
  const dims = Number(dimsRaw ?? "512");
  if (!Number.isInteger(dims) || dims < 0 || dims > 4096)
    throw new ConfigError(
      "embeddings_dims must be a whole number from 0 (the model's own) to 4096.",
    );
  const min = Number(minRaw ?? "0.3");
  if (!(min >= 0 && min < 1)) throw new ConfigError("embeddings_min must be from 0 to below 1.");
  return {
    url: (m[1] as string).replace(/\/+$/, ""),
    model: m[2] as string,
    key: key?.trim() || null,
    dims,
    min,
  };
}

function parsePort(v: string | undefined, name: string): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 65535)
    throw new ConfigError(`${name} must be a port number (0–65535).`);
  return n;
}

function parseUrl(v: string, name: string): string {
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    throw new ConfigError(`${name} is not a URL: ${v}`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:")
    throw new ConfigError(`${name} must be http(s).`);
  return u.origin;
}

/** The URL's explicit port. Without one the server is behind a proxy, so it listens on the defaults. */
function urlPort(url: string): number | undefined {
  const u = new URL(url);
  return u.port ? Number(u.port) : undefined;
}
