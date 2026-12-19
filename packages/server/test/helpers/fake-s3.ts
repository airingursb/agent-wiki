import { S3BlobStore } from "../../src/blobs/s3.js";
import { EMPTY_SHA256, sha256Hex, sign } from "../../src/blobs/sigv4.js";

/**
 * An in-memory S3 that re-signs every request with the fake's own copy of the
 * secret and refuses mismatches, and checks the payload hash against the body.
 */
export function fakeS3(opts: { failFirst?: number; bucket?: string } = {}) {
  const objects = new Map<string, Uint8Array>();
  const seen: { method: string; path: string }[] = [];
  let failures = opts.failFirst ?? 0;
  const fetchFn = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const headers = Object.fromEntries(
      Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [
        k.toLowerCase(),
        v,
      ]),
    );
    const body = init.body ? new Uint8Array(init.body as Buffer) : undefined;
    seen.push({ method, path: url.pathname + url.search });
    if (failures > 0) {
      failures--;
      return new Response("<Error><Code>InternalError</Code></Error>", { status: 500 });
    }
    if (headers["x-amz-content-sha256"] !== (body ? sha256Hex(body) : EMPTY_SHA256)) {
      return new Response("<Error><Code>XAmzContentSHA256Mismatch</Code></Error>", { status: 400 });
    }
    const signed = /SignedHeaders=([^,]+)/.exec(headers.authorization ?? "")?.[1]?.split(";") ?? [];
    const resign = sign({
      method,
      url,
      headers: Object.fromEntries(
        signed
          .filter((n) => !["host", "x-amz-date", "x-amz-content-sha256"].includes(n))
          .map((n) => [n, headers[n] ?? ""]),
      ),
      payloadHash: headers["x-amz-content-sha256"] as string,
      region: "auto",
      date: new Date(
        (headers["x-amz-date"] as string).replace(
          /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/,
          "$1-$2-$3T$4:$5:$6Z",
        ),
      ),
      credentials: { accessKeyId: "key", secretAccessKey: "secret" },
    });
    if (resign.authorization !== headers.authorization) {
      return new Response("<Error><Code>SignatureDoesNotMatch</Code></Error>", { status: 403 });
    }
    const base = "/storage/v1/s3/";
    const rest = decodeURIComponent(url.pathname.slice(base.length));
    const [bucket, ...keyParts] = rest.split("/");
    if (bucket !== (opts.bucket ?? "awiki")) {
      return new Response("<Error><Code>NoSuchBucket</Code></Error>", { status: 404 });
    }
    const key = keyParts.join("/");
    if (method === "GET" && key === "") {
      return new Response("<ListBucketResult></ListBucketResult>", { status: 200 });
    }
    if (method === "PUT") {
      objects.set(key, body ?? new Uint8Array());
      return new Response(null, { status: 200 });
    }
    const obj = objects.get(key);
    if (!obj)
      return new Response(method === "HEAD" ? null : "<Error><Code>NoSuchKey</Code></Error>", {
        status: 404,
      });
    return new Response(method === "HEAD" ? null : Buffer.from(obj), { status: 200 });
  }) as typeof fetch;
  return { fetch: fetchFn, objects, seen };
}

export function s3Store(fake: ReturnType<typeof fakeS3>, bucket = "awiki") {
  return new S3BlobStore({
    bucket,
    prefix: "blobs",
    endpoint: "https://ref.supabase.co/storage/v1/s3",
    region: "auto",
    credentials: { accessKeyId: "key", secretAccessKey: "secret" },
    fetch: fake.fetch,
  });
}
