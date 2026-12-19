import { createHash } from "node:crypto";
import { AwikiError } from "@awiki/core";

/**
 * Content-addressed storage for version bodies and assets. A blob is named by
 * the sha256 of its bytes, so identical content is stored once and a stored
 * blob can never change (AGENTS.md hard rule 5).
 */
export interface BlobStore {
  /** Stores `bytes` and returns its address. Storing the same bytes twice is a no-op. */
  put(bytes: Uint8Array): Promise<BlobRef>;
  /** Returns the bytes, or null when no such blob exists. Throws if stored bytes are corrupt. */
  get(sha256: string): Promise<Uint8Array | null>;
  has(sha256: string): Promise<boolean>;
  /** Throws when the store can't be used (for `/ready`): the location is missing or unwritable. */
  ready(): Promise<void>;
}

export interface BlobRef {
  sha256: string;
  size: number;
}

const SHA256 = /^[0-9a-f]{64}$/;

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Rejects anything that is not a lower-case sha256, which also rules out path tricks. */
export function assertSha256(value: string): void {
  if (!SHA256.test(value)) {
    throw new AwikiError("invalid_argument", `"${value}" is not a sha256 blob address.`);
  }
}

/** Throws when bytes read back do not hash to the address they were stored under. */
export function verifyBlob(sha256: string, bytes: Uint8Array): Uint8Array {
  if (sha256Hex(bytes) !== sha256) {
    throw new AwikiError("internal", `Blob ${sha256} is corrupt.`);
  }
  return bytes;
}
