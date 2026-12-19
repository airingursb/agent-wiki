import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AwikiError } from "@awiki/core";
import { afterEach, describe, expect, it } from "vitest";
import { type BlobStore, DiskBlobStore, MemoryBlobStore, sha256Hex } from "../src/blobs/index.js";
import { fakeS3, s3Store } from "./helpers/fake-s3.js";

const enc = new TextEncoder();
const HELLO = enc.encode("hello");
const HELLO_SHA = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});
async function tempDir(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "awiki-blobs-"));
  dirs.push(d);
  return d;
}

const stores: [string, () => Promise<BlobStore>][] = [
  ["MemoryBlobStore", async () => new MemoryBlobStore()],
  ["DiskBlobStore", async () => new DiskBlobStore(await tempDir())],
  ["S3BlobStore", async () => s3Store(fakeS3())],
];

describe.each(stores)("%s", (_name, make) => {
  it("addresses blobs by sha256", async () => {
    const store = await make();
    expect(await store.put(HELLO)).toEqual({ sha256: HELLO_SHA, size: 5 });
    expect(await store.has(HELLO_SHA)).toBe(true);
    expect(new TextDecoder().decode((await store.get(HELLO_SHA)) ?? undefined)).toBe("hello");
  });

  it("stores identical bytes once and is idempotent", async () => {
    const store = await make();
    const [a, b] = await Promise.all([store.put(HELLO), store.put(enc.encode("hello"))]);
    expect(a).toEqual(b);
  });

  it("handles empty and binary blobs", async () => {
    const store = await make();
    const empty = await store.put(new Uint8Array());
    expect(empty.size).toBe(0);
    expect((await store.get(empty.sha256))?.byteLength).toBe(0);
    const bin = Uint8Array.from({ length: 256 }, (_, i) => i);
    const ref = await store.put(bin);
    expect(await store.get(ref.sha256)).toEqual(bin);
  });

  it("returns null for missing blobs", async () => {
    const store = await make();
    expect(await store.get("0".repeat(64))).toBeNull();
    expect(await store.has("0".repeat(64))).toBe(false);
  });

  it("is not affected by callers mutating their buffer", async () => {
    const store = await make();
    const bytes = enc.encode("mutable");
    const { sha256 } = await store.put(bytes);
    bytes[0] = 0;
    expect(new TextDecoder().decode((await store.get(sha256)) ?? undefined)).toBe("mutable");
  });

  it.each(["", "abc", "../../etc/passwd", "A".repeat(64), `${HELLO_SHA}/x`])(
    "rejects bad address %j",
    async (addr) => {
      const store = await make();
      await expect(store.get(addr)).rejects.toBeInstanceOf(AwikiError);
      await expect(store.has(addr)).rejects.toBeInstanceOf(AwikiError);
    },
  );
});

describe("DiskBlobStore on disk", () => {
  it("shards blobs and leaves no temp files", async () => {
    const root = await tempDir();
    await new DiskBlobStore(root).put(HELLO);
    expect(await readdir(join(root, "2c", "f2"))).toEqual([HELLO_SHA]);
    expect(await readdir(join(root, "tmp"))).toEqual([]);
  });

  it("detects corrupted blobs", async () => {
    const root = await tempDir();
    const store = new DiskBlobStore(root);
    await store.put(HELLO);
    await writeFile(join(root, "2c", "f2", HELLO_SHA), "tampered");
    await expect(store.get(HELLO_SHA)).rejects.toMatchObject({ code: "internal" });
  });

  it("survives many concurrent writers of the same content", async () => {
    const store = new DiskBlobStore(await tempDir());
    const bytes = enc.encode("x".repeat(100_000));
    const refs = await Promise.all(Array.from({ length: 20 }, () => store.put(bytes)));
    expect(new Set(refs.map((r) => r.sha256)).size).toBe(1);
    expect(sha256Hex((await store.get(refs[0]?.sha256 ?? "")) ?? new Uint8Array())).toBe(
      refs[0]?.sha256,
    );
  });
});
