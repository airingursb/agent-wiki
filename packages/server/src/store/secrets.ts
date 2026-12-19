import { createHash, randomBytes } from "node:crypto";

/** sha256 hex of a secret; only hashes are stored (§12.6, §12.7). */
export function hashSecret(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("hex");
}

/** 32 random bytes, base64url (43 chars). */
export function randomSecret(): string {
  return randomBytes(32).toString("base64url");
}

/** API token plaintext: `awiki_` + 43 base64url chars (§12.6). Shown once. */
export function newTokenSecret(): string {
  return `awiki_${randomSecret()}`;
}

export const TOKEN_SECRET = /^awiki_[A-Za-z0-9_-]{43}$/;
