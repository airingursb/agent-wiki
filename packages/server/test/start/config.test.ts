import { describe, expect, it } from "vitest";
import { ConfigError, loadStartConfig } from "../../src/start/config.js";
import { parseToml } from "../../src/start/toml.js";

const cwd = "/srv";
const load = (o: { flags?: Record<string, string>; env?: Record<string, string>; file?: string }) =>
  loadStartConfig({
    flags: o.flags ?? {},
    env: o.env ?? {},
    ...(o.file !== undefined ? { file: o.file } : {}),
    cwd,
  });

describe("parseToml", () => {
  it("reads the subset awiki.toml uses", () => {
    expect(
      parseToml(`# comment
data_dir = "./data"   # trailing
port = 8_080
signup = 'open'
[content]
external = "none"
[limits]
body = 1048576
enabled = true
quoted = "a \\"b\\" \\\\ c"
`),
    ).toEqual({
      data_dir: "./data",
      port: 8080,
      signup: "open",
      "content.external": "none",
      "limits.body": 1048576,
      "limits.enabled": true,
      "limits.quoted": 'a "b" \\ c',
    });
  });

  it.each([
    ["arrays", "a = [1, 2]"],
    ["inline tables", "a = { b = 1 }"],
    ["floats", "a = 1.5"],
    ["unterminated strings", 'a = "x'],
    ["junk after a string", 'a = "x" y'],
    ["duplicate keys", "a = 1\na = 2"],
    ["missing =", "a"],
    ["quoted keys", '"a b" = 1'],
    ["bad escapes", 'a = "\\q"'],
  ])("rejects %s with a line number", (_, text) => {
    expect(() => parseToml(text)).toThrow(/line \d+/);
  });
});

describe("loadStartConfig", () => {
  it("has the §18.2 defaults", () => {
    const { config, warnings } = load({});
    expect(config).toEqual({
      dataDir: "/srv/awiki-data",
      publicUrl: "http://localhost:7420",
      contentUrl: "http://127.0.0.1:7421",
      databaseUrl: null,
      databaseDirectUrl: null,
      databaseSchema: "awiki",
      blobsDir: "/srv/awiki-data/blobs",
      s3: null,
      trustProxy: 0,
      embeddings: null,
      databaseCa: null,
      contentExternal: "https",
      port: 7420,
      contentPort: 7421,
      host: "127.0.0.1",
      bootstrapAdmin: null,
      jobShutdownMs: 8000,
      chromium: null,
      chromiumSandbox: true,
    });
    expect(warnings).toEqual([]);
  });

  it("takes flags over env over file over defaults", () => {
    const file =
      'data_dir = "file"\npublic_url = "http://file:1"\ncontent_url = "http://cfile:2"\nbootstrap_admin = "fileadmin"';
    const env = { AWIKI_DATA: "env", AWIKI_PUBLIC_URL: "http://env:3" };
    const flags = { data: "flag" };
    const { config } = load({ flags, env, file });
    expect(config.dataDir).toBe("/srv/flag");
    expect(config.publicUrl).toBe("http://env:3");
    expect(config.contentUrl).toBe("http://cfile:2");
    expect(config.bootstrapAdmin).toBe("fileadmin");
    expect(load({ env, file }).config.dataDir).toBe("/srv/env");
    expect(load({ file }).config.dataDir).toBe("/srv/file");
    // An empty env var doesn't override the file.
    expect(load({ env: { AWIKI_DATA: "" }, file }).config.dataDir).toBe("/srv/file");
  });

  it("derives ports from URLs, and defaults behind a proxy", () => {
    expect(load({ flags: { port: "9000" } }).config).toMatchObject({
      publicUrl: "http://localhost:9000",
      contentUrl: "http://127.0.0.1:9001",
      port: 9000,
      contentPort: 9001,
    });
    expect(
      load({
        env: {
          AWIKI_PUBLIC_URL: "https://wiki.example.com",
          AWIKI_CONTENT_URL: "https://pages.example.net/x",
        },
      }).config,
    ).toMatchObject({
      publicUrl: "https://wiki.example.com",
      contentUrl: "https://pages.example.net",
      port: 7420,
      contentPort: 7421,
    });
    expect(
      load({ flags: { publicUrl: "http://localhost:8000", contentPort: "8100" } }).config,
    ).toMatchObject({
      port: 8000,
      contentPort: 8100,
      contentUrl: "http://127.0.0.1:8100",
    });
  });

  it("reads Postgres, blobs and content settings", () => {
    const { config } = load({
      env: {
        AWIKI_DATABASE_URL: "postgres://u@db:6543/postgres",
        AWIKI_DATABASE_DIRECT_URL: "postgres://u@db:5432/postgres",
        AWIKI_DATABASE_SCHEMA: "wiki",
        AWIKI_BLOBS: "disk:/var/blobs",
      },
      file: '[content]\nexternal = "none"',
    });
    expect(config).toMatchObject({
      databaseUrl: "postgres://u@db:6543/postgres",
      databaseDirectUrl: "postgres://u@db:5432/postgres",
      databaseSchema: "wiki",
      blobsDir: "/var/blobs",
      s3: null,
      trustProxy: 0,
      embeddings: null,
      databaseCa: null,
      contentExternal: "none",
    });
  });

  it.each([
    [{ flags: { port: "70000" } }, /port/],
    [{ flags: { publicUrl: "ftp://x" } }, /public_url/],
    [{ flags: { contentUrl: "not a url" } }, /content_url/],
    [{ flags: { databaseUrl: "mysql://x" } }, /postgres/],
    [{ env: { AWIKI_BLOBS: "s3://bucket" } }, /AWIKI_S3_ACCESS_KEY_ID/],
    [{ env: { AWIKI_BLOBS: "gs://bucket" } }, /disk:<dir> or s3:/],
    [{ env: { AWIKI_CONTENT_EXTERNAL: "all" } }, /content.external/],
    [{ env: { AWIKI_TRUST_PROXY: "-1" } }, /trust_proxy/],
    [{ env: { AWIKI_JOB_SHUTDOWN_MS: "8s" } }, /job_shutdown_ms/],
    [{ env: { AWIKI_JOB_SHUTDOWN_MS: "-1" } }, /job_shutdown_ms/],
    [
      {
        flags: { port: "8080", contentPort: "8080" },
        env: {
          AWIKI_PUBLIC_URL: "https://a.example.com",
          AWIKI_CONTENT_URL: "https://a.example.com:8443",
        },
      },
      /different host names/,
    ],
  ])("rejects bad settings: %j", (input, message) => {
    expect(() => load(input)).toThrow(ConfigError);
    expect(() => load(input)).toThrow(message);
  });

  it("reads S3 blobs from flags, env or file, with credentials from env", () => {
    const env = {
      AWIKI_S3_ACCESS_KEY_ID: "id",
      AWIKI_S3_SECRET_ACCESS_KEY: "sk",
    };
    const { config } = load({
      env,
      file: 'blobs = "s3://awiki/prod?endpoint=https://ref.supabase.co/storage/v1/s3&region=eu-central-1"',
    });
    expect(config.s3).toEqual({
      bucket: "awiki",
      prefix: "prod",
      endpoint: "https://ref.supabase.co/storage/v1/s3",
      region: "eu-central-1",
      credentials: { accessKeyId: "id", secretAccessKey: "sk" },
    });
    expect(load({ env, flags: { blobs: "s3://other" } }).config.s3?.bucket).toBe("other");
    expect(load({ env, flags: { blobs: "disk:/x" } }).config).toMatchObject({
      s3: null,
      trustProxy: 0,
      embeddings: null,
      databaseCa: null,
      blobsDir: "/x",
    });
  });

  it("allows one port for both origins when their host names differ", () => {
    const { config } = load({
      flags: { port: "8080", contentPort: "8080" },
      env: {
        AWIKI_PUBLIC_URL: "https://wiki.example.com",
        AWIKI_CONTENT_URL: "https://wiki-content.example.net",
        AWIKI_TRUST_PROXY: "1",
      },
    });
    expect(config).toMatchObject({ port: 8080, contentPort: 8080, trustProxy: 1 });
    expect(load({}).config.trustProxy).toBe(0);
  });

  it("waits for jobs less than the usual stop timeouts, and reads job_shutdown_ms", () => {
    // Docker stops after 10 s; jobs must be handed back before that.
    expect(load({}).config.jobShutdownMs).toBeLessThan(10_000);
    expect(load({ env: { AWIKI_JOB_SHUTDOWN_MS: "3000" } }).config.jobShutdownMs).toBe(3000);
    expect(load({ file: "job_shutdown_ms = 4000" }).config.jobShutdownMs).toBe(4000);
  });

  it("warns about unknown file keys but accepts later ones", () => {
    const { warnings } = load({ file: 'dta_dir = "x"\nsignup = "open"\n[limits]\nbody = 1' });
    expect(warnings).toEqual(["awiki.toml: unknown key dta_dir (ignored)"]);
  });

  it("reads the embeddings provider, its key from env only (D41)", () => {
    const e = (AWIKI_EMBEDDINGS: string, more: Record<string, string> = {}) =>
      load({ env: { AWIKI_EMBEDDINGS, ...more } }).config.embeddings;
    expect(e("none")).toBeNull();
    expect(e("openai-compatible:http://localhost:11434/v1:nomic-embed-text:latest")).toEqual({
      url: "http://localhost:11434/v1",
      model: "nomic-embed-text:latest",
      key: null,
      dims: 512,
      min: 0.3,
    });
    expect(e("openai-compatible:http://[::1]:8080:m")?.url).toBe("http://[::1]:8080");
    expect(
      e("openai-compatible:https://api.example.com/v1/:m", {
        AWIKI_EMBEDDINGS_KEY: " k ",
        AWIKI_EMBEDDINGS_DIMS: "0",
        AWIKI_EMBEDDINGS_MIN: "0.55",
      }),
    ).toEqual({ url: "https://api.example.com/v1", model: "m", key: "k", dims: 0, min: 0.55 });
    const file = 'embeddings = "openai-compatible:https://e.example/v1:m"\nembeddings_min = "0.4"';
    expect(load({ file }).config.embeddings?.min).toBe(0.4);
    for (const bad of [
      "openai",
      "openai-compatible:m",
      "openai-compatible:ftp://x/v1:m",
      "openai-compatible:https://key@x.example/v1:m",
    ])
      expect(() => e(bad), bad).toThrow(ConfigError);
    const ok = "openai-compatible:https://e.example/v1:m";
    expect(() => e(ok, { AWIKI_EMBEDDINGS_DIMS: "x" })).toThrow(ConfigError);
    expect(() => e(ok, { AWIKI_EMBEDDINGS_MIN: "1" })).toThrow(ConfigError);
  });
});
