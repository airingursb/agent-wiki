import { describe, expect, it } from "vitest";
import { parseS3Url, S3BlobStore } from "../src/blobs/s3.js";
import { EMPTY_SHA256, sha256Hex, sign } from "../src/blobs/sigv4.js";
import { fakeS3, s3Store } from "./helpers/fake-s3.js";

const CREDS = {
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
};
const DAY = new Date("2013-05-24T00:00:00Z");
const sig = (h: Record<string, string>) =>
  /Signature=([0-9a-f]{64})/.exec(h.authorization ?? "")?.[1];

/** The worked examples in the S3 SigV4 documentation ("Signature Calculations … Authorization Header"). */
describe("SigV4 against the published S3 examples", () => {
  it("GET Object", () => {
    const h = sign({
      method: "GET",
      url: new URL("https://examplebucket.s3.amazonaws.com/test.txt"),
      headers: { range: "bytes=0-9" },
      payloadHash: EMPTY_SHA256,
      region: "us-east-1",
      date: DAY,
      credentials: CREDS,
    });
    expect(sig(h)).toBe("f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41");
    expect(h.authorization).toContain(
      "Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date,",
    );
  });

  it("PUT Object", () => {
    const body = "Welcome to Amazon S3.";
    const h = sign({
      method: "PUT",
      url: new URL("https://examplebucket.s3.amazonaws.com/test%24file.text"),
      headers: {
        date: "Fri, 24 May 2013 00:00:00 GMT",
        "x-amz-storage-class": "REDUCED_REDUNDANCY",
      },
      payloadHash: sha256Hex(body),
      region: "us-east-1",
      date: DAY,
      credentials: CREDS,
    });
    expect(sig(h)).toBe("98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd");
  });

  it("GET Bucket (list objects) with a query", () => {
    const h = sign({
      method: "GET",
      url: new URL("https://examplebucket.s3.amazonaws.com/?max-keys=2&prefix=J"),
      headers: {},
      payloadHash: EMPTY_SHA256,
      region: "us-east-1",
      date: DAY,
      credentials: CREDS,
    });
    expect(sig(h)).toBe("34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7");
  });
});

it("signs the query in canonical order whatever order it is sent in", () => {
  const at = (q: string) =>
    sign({
      method: "GET",
      url: new URL(`https://examplebucket.s3.amazonaws.com/?${q}`),
      headers: {},
      payloadHash: EMPTY_SHA256,
      region: "us-east-1",
      date: DAY,
      credentials: CREDS,
    }).authorization;
  expect(at("prefix=J&max-keys=2")).toBe(at("max-keys=2&prefix=J"));
});

describe("S3BlobStore specifics", () => {
  const HELLO = new TextEncoder().encode("hello");
  const SHA = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";

  it("keys blobs under the prefix and the endpoint's base path", async () => {
    const fake = fakeS3();
    await s3Store(fake).put(HELLO);
    expect([...fake.objects.keys()]).toEqual([`blobs/2c/f2/${SHA}`]);
    expect(fake.seen.at(-1)).toEqual({
      method: "PUT",
      path: `/storage/v1/s3/awiki/blobs/2c/f2/${SHA}`,
    });
  });

  it("skips the upload when the blob is already there", async () => {
    const fake = fakeS3();
    const store = s3Store(fake);
    await store.put(HELLO);
    await store.put(HELLO);
    expect(fake.seen.filter((r) => r.method === "PUT")).toHaveLength(1);
  });

  it("uploads the bytes it hashed even if the caller changes its buffer meanwhile", async () => {
    const fake = fakeS3();
    const store = s3Store(fake);
    const bytes = new TextEncoder().encode("hello");
    const pending = store.put(bytes);
    bytes[0] = "j".charCodeAt(0);
    const ref = await pending;
    expect(ref.sha256).toBe(SHA);
    expect(new TextDecoder().decode((await store.get(SHA)) ?? undefined)).toBe("hello");
  });

  it("retries 5xx responses", async () => {
    const fake = fakeS3({ failFirst: 2 });
    expect(await s3Store(fake).has(SHA)).toBe(false);
    expect(fake.seen).toHaveLength(3);
  });

  it("detects corrupt objects", async () => {
    const fake = fakeS3();
    const store = s3Store(fake);
    await store.put(HELLO);
    fake.objects.set(`blobs/2c/f2/${SHA}`, new TextEncoder().encode("jello"));
    await expect(store.get(SHA)).rejects.toThrow(/corrupt/);
  });

  it("ready() lists the bucket and fails on a missing one", async () => {
    const fake = fakeS3();
    await s3Store(fake).ready();
    expect(fake.seen.at(-1)?.path).toBe(
      "/storage/v1/s3/awiki?list-type=2&max-keys=1&prefix=blobs%2F",
    );
    await expect(s3Store(fake, "nope").ready()).rejects.toThrow(/HTTP 404 NoSuchBucket/);
  });

  it("refuses a bad signature", async () => {
    const fake = fakeS3();
    const store = new S3BlobStore({
      bucket: "awiki",
      prefix: "",
      endpoint: "https://ref.supabase.co/storage/v1/s3",
      region: "auto",
      credentials: { accessKeyId: "key", secretAccessKey: "wrong" },
      fetch: fake.fetch,
    });
    await expect(store.has(SHA)).rejects.toThrow(/HTTP 403/);
  });
});

describe("parseS3Url", () => {
  const env = { AWIKI_S3_ACCESS_KEY_ID: "id", AWIKI_S3_SECRET_ACCESS_KEY: "sk" };

  it("reads bucket, prefix, endpoint and region; credentials from env", () => {
    expect(
      parseS3Url(
        "s3://awiki/prod/blobs/?endpoint=https://ref.supabase.co/storage/v1/s3&region=eu-central-1",
        env,
      ),
    ).toEqual({
      bucket: "awiki",
      prefix: "prod/blobs",
      endpoint: "https://ref.supabase.co/storage/v1/s3",
      region: "eu-central-1",
      credentials: { accessKeyId: "id", secretAccessKey: "sk" },
    });
  });

  it("defaults to AWS and falls back to AWS_* credentials", () => {
    expect(
      parseS3Url("s3://b", {
        AWS_ACCESS_KEY_ID: "a",
        AWS_SECRET_ACCESS_KEY: "s",
        AWS_SESSION_TOKEN: "t",
        AWS_REGION: "us-west-2",
      }),
    ).toMatchObject({
      prefix: "",
      endpoint: "https://s3.us-west-2.amazonaws.com",
      credentials: { accessKeyId: "a", secretAccessKey: "s", sessionToken: "t" },
    });
  });

  it("rejects missing credentials, credentials in the URL and other schemes", () => {
    expect(() => parseS3Url("s3://b", {})).toThrow(/AWIKI_S3_ACCESS_KEY_ID/);
    expect(() => parseS3Url("s3://id:sk@b", env)).toThrow(/not in the URL/);
    expect(() => parseS3Url("gs://b", env)).toThrow(/s3:\/\//);
    expect(() => parseS3Url("s3://b?endpoint=ftp://x", env)).toThrow(/http/);
  });
});
