import { type Credentials, EMPTY_SHA256, sign, uriEncode } from "./sigv4.js";
import { assertSha256, type BlobRef, type BlobStore, sha256Hex, verifyBlob } from "./store.js";

/**
 * Blobs in an S3-compatible bucket (§6.2), e.g. Supabase Storage (D29).
 * Keys are `<prefix>/<aa>/<bb>/<sha256>`; path-style URLs under `endpoint`,
 * which may carry a base path (Supabase: `https://<ref>.supabase.co/storage/v1/s3`).
 * Keep the bucket private: bodies are served by the content origin, never by
 * bucket URLs.
 */
export interface S3Options {
  bucket: string;
  /** Key prefix without leading or trailing slashes; may be empty. */
  prefix: string;
  endpoint: string;
  region: string;
  credentials: Credentials;
  fetch?: typeof fetch;
  now?: () => Date;
  timeoutMs?: number;
}

const RETRIES = [200, 1000];

export class S3BlobStore implements BlobStore {
  private readonly base: URL;
  private readonly fetch: typeof fetch;

  constructor(private readonly o: S3Options) {
    const base = new URL(o.endpoint);
    base.pathname = `${base.pathname.replace(/\/+$/, "")}/${uriEncode(o.bucket)}`;
    this.base = base;
    this.fetch = o.fetch ?? ((input, init) => fetch(input, init));
  }

  /** The object URL for a key (each path segment encoded once, as it is signed). */
  private urlOf(key: string): URL {
    const url = new URL(this.base.toString());
    url.pathname = `${this.base.pathname}/${uriEncode(key, true)}`;
    return url;
  }

  private keyOf(sha256: string): string {
    const rel = `${sha256.slice(0, 2)}/${sha256.slice(2, 4)}/${sha256}`;
    return this.o.prefix ? `${this.o.prefix}/${rel}` : rel;
  }

  private async send(method: string, url: URL, body?: Uint8Array): Promise<Response> {
    const payloadHash = body ? sha256Hex(body) : EMPTY_SHA256;
    for (let attempt = 0; ; attempt++) {
      const headers = sign({
        method,
        url,
        headers: body ? { "content-type": "application/octet-stream" } : {},
        payloadHash,
        region: this.o.region,
        date: this.o.now?.() ?? new Date(),
        credentials: this.o.credentials,
      });
      delete headers.host; // fetch sets it; it was signed from the URL
      let res: Response | null = null;
      try {
        res = await this.fetch(url.toString(), {
          method,
          headers,
          ...(body ? { body: Buffer.from(body) } : {}),
          signal: AbortSignal.timeout(this.o.timeoutMs ?? 30_000),
        });
      } catch (err) {
        if (attempt >= RETRIES.length)
          throw new Error(`S3 ${method} ${url.pathname} failed: ${(err as Error).message}`);
      }
      if (res && (res.status < 500 || attempt >= RETRIES.length)) return res;
      await res?.arrayBuffer().catch(() => null);
      await new Promise((r) => setTimeout(r, RETRIES[attempt]));
    }
  }

  private async fail(res: Response, what: string): Promise<never> {
    const text = (await res.text().catch(() => "")).slice(0, 300);
    const code = /<Code>([^<]+)<\/Code>/.exec(text)?.[1] ?? text;
    throw new Error(`S3 ${what}: HTTP ${res.status}${code ? ` ${code}` : ""}`);
  }

  async put(bytes: Uint8Array): Promise<BlobRef> {
    // Snapshot before any await: the caller may reuse its buffer meanwhile, and
    // the hash and the upload must be of the same bytes.
    const copy = Uint8Array.from(bytes);
    const sha256 = sha256Hex(copy);
    const ref = { sha256, size: copy.byteLength };
    if (await this.has(sha256)) return ref;
    const res = await this.send("PUT", this.urlOf(this.keyOf(sha256)), copy);
    if (!res.ok) await this.fail(res, `put ${sha256}`);
    await res.arrayBuffer().catch(() => null);
    return ref;
  }

  async get(sha256: string): Promise<Uint8Array | null> {
    assertSha256(sha256);
    const res = await this.send("GET", this.urlOf(this.keyOf(sha256)));
    if (res.status === 404) {
      await res.arrayBuffer().catch(() => null);
      return null;
    }
    if (!res.ok) await this.fail(res, `get ${sha256}`);
    return verifyBlob(sha256, new Uint8Array(await res.arrayBuffer()));
  }

  async has(sha256: string): Promise<boolean> {
    assertSha256(sha256);
    const res = await this.send("HEAD", this.urlOf(this.keyOf(sha256)));
    await res.arrayBuffer().catch(() => null);
    if (res.status === 404) return false;
    if (!res.ok) await this.fail(res, `head ${sha256}`);
    return true;
  }

  /** Lists at most one key under the prefix: proves the bucket exists and the keys can read it. */
  async ready(): Promise<void> {
    const url = new URL(this.base.toString());
    url.searchParams.set("list-type", "2");
    url.searchParams.set("max-keys", "1");
    if (this.o.prefix) url.searchParams.set("prefix", `${this.o.prefix}/`);
    const res = await this.send("GET", url);
    if (!res.ok) await this.fail(res, `bucket ${this.o.bucket}`);
    await res.arrayBuffer().catch(() => null);
  }
}

/**
 * Parses `s3://bucket/prefix?endpoint=…&region=…`. Credentials come from
 * `AWIKI_S3_ACCESS_KEY_ID` / `AWIKI_S3_SECRET_ACCESS_KEY` (or the `AWS_*`
 * names), never from the URL, so the config file holds no secrets.
 */
export function parseS3Url(
  raw: string,
  env: Record<string, string | undefined>,
): Omit<S3Options, "fetch" | "now" | "timeoutMs"> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`blobs = ${raw} is not a URL.`);
  }
  if (u.protocol !== "s3:" || !u.hostname)
    throw new Error(`blobs = ${raw}: expected s3://bucket/prefix.`);
  if (u.username || u.password)
    throw new Error(
      "Put S3 credentials in AWIKI_S3_ACCESS_KEY_ID / AWIKI_S3_SECRET_ACCESS_KEY, not in the URL.",
    );
  const region =
    u.searchParams.get("region") ?? env.AWIKI_S3_REGION ?? env.AWS_REGION ?? "us-east-1";
  const endpoint =
    u.searchParams.get("endpoint") ?? env.AWIKI_S3_ENDPOINT ?? `https://s3.${region}.amazonaws.com`;
  const e = new URL(endpoint);
  if (e.protocol !== "https:" && e.protocol !== "http:")
    throw new Error(`S3 endpoint must be http(s): ${endpoint}`);
  const accessKeyId = env.AWIKI_S3_ACCESS_KEY_ID ?? env.AWS_ACCESS_KEY_ID;
  const secretAccessKey = env.AWIKI_S3_SECRET_ACCESS_KEY ?? env.AWS_SECRET_ACCESS_KEY;
  if (!accessKeyId || !secretAccessKey) {
    throw new Error("S3 blobs need AWIKI_S3_ACCESS_KEY_ID and AWIKI_S3_SECRET_ACCESS_KEY.");
  }
  const sessionToken = env.AWIKI_S3_SESSION_TOKEN ?? env.AWS_SESSION_TOKEN;
  return {
    bucket: decodeURIComponent(u.hostname),
    prefix: decodeURIComponent(u.pathname).replace(/^\/+|\/+$/g, ""),
    endpoint,
    region,
    credentials: { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) },
  };
}
