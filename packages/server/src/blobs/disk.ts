import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { assertSha256, type BlobRef, type BlobStore, sha256Hex, verifyBlob } from "./store.js";

/**
 * Blobs on local disk under `<root>/<aa>/<bb>/<sha256>`. Writes go to a temp
 * file in `<root>/tmp` first and are renamed into place, so a reader never
 * sees a half-written blob and concurrent writers of the same bytes are safe.
 */
export class DiskBlobStore implements BlobStore {
  constructor(private readonly root: string) {}

  private pathOf(sha256: string): string {
    return join(this.root, sha256.slice(0, 2), sha256.slice(2, 4), sha256);
  }

  async put(bytes: Uint8Array): Promise<BlobRef> {
    const sha256 = sha256Hex(bytes);
    const ref = { sha256, size: bytes.byteLength };
    const target = this.pathOf(sha256);
    if (await exists(target)) return ref;

    const tmpDir = join(this.root, "tmp");
    await mkdir(tmpDir, { recursive: true });
    await mkdir(join(target, ".."), { recursive: true });
    const tmp = join(tmpDir, `${sha256}.${randomUUID()}`);
    try {
      await writeFile(tmp, bytes, { flag: "wx" });
      await rename(tmp, target);
    } finally {
      await rm(tmp, { force: true });
    }
    return ref;
  }

  async get(sha256: string): Promise<Uint8Array | null> {
    assertSha256(sha256);
    try {
      const buf = await readFile(this.pathOf(sha256));
      return verifyBlob(sha256, new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
  }

  /** The root must be a readable, writable directory; a missing root (unmounted volume) fails. */
  async ready(): Promise<void> {
    const s = await stat(this.root);
    if (!s.isDirectory()) throw new Error(`${this.root} is not a directory`);
    await access(this.root, constants.R_OK | constants.W_OK);
  }

  async has(sha256: string): Promise<boolean> {
    assertSha256(sha256);
    return exists(this.pathOf(sha256));
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
}
