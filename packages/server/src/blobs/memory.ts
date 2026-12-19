import { assertSha256, type BlobRef, type BlobStore, sha256Hex, verifyBlob } from "./store.js";

/** In-memory blob store for tests and throwaway servers. */
export class MemoryBlobStore implements BlobStore {
  private readonly blobs = new Map<string, Uint8Array>();

  async put(bytes: Uint8Array): Promise<BlobRef> {
    const sha256 = sha256Hex(bytes);
    if (!this.blobs.has(sha256)) this.blobs.set(sha256, Uint8Array.from(bytes));
    return { sha256, size: bytes.byteLength };
  }

  async get(sha256: string): Promise<Uint8Array | null> {
    assertSha256(sha256);
    const bytes = this.blobs.get(sha256);
    return bytes ? verifyBlob(sha256, Uint8Array.from(bytes)) : null;
  }

  async ready(): Promise<void> {}

  async has(sha256: string): Promise<boolean> {
    assertSha256(sha256);
    return this.blobs.has(sha256);
  }
}
