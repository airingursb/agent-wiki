/**
 * Stateless signed tokens (§8.3, §16.5): content passes and password-page
 * unlock tokens.
 *
 *   token = base64url(JSON payload) + "." + base64url(HMAC-SHA256(key, purpose ‖ 0 ‖ payload))
 *
 * The purpose is mixed into the MAC, so a pass can never be replayed as an
 * unlock token or the other way round. Verification is constant time and
 * returns null for anything malformed, tampered with, signed with another key
 * or expired; callers don't learn which.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

/** Passes last 10 minutes (D10). */
export const PASS_TTL_MS = 10 * 60 * 1000;
/** Unlocks last 24 hours (§12.2). */
export const UNLOCK_TTL_MS = 24 * 60 * 60 * 1000;

type Purpose = "pass" | "unlock";

function mac(key: Uint8Array, purpose: Purpose, payload: string): Buffer {
  return createHmac("sha256", key).update(`${purpose}\0${payload}`, "utf8").digest();
}

function sign(key: Uint8Array, purpose: Purpose, value: object): string {
  const payload = Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
  return `${payload}.${mac(key, purpose, payload).toString("base64url")}`;
}

const TOKEN = /^([A-Za-z0-9_-]{1,2048})\.([A-Za-z0-9_-]{43})$/;

function open(
  key: Uint8Array,
  purpose: Purpose,
  token: string,
  now: number,
): Record<string, unknown> | null {
  const m = TOKEN.exec(token);
  if (!m) return null;
  const [, payload = "", sig = ""] = m;
  const expected = mac(key, purpose, payload);
  const given = Buffer.from(sig, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.exp !== "number" || !Number.isFinite(v.exp) || v.exp <= now) return null;
  return v;
}

export interface Pass {
  /** Version id the pass serves. */
  v: string;
  /** Page id of that version. */
  p: string;
  /** Actor the pass was issued to, null for anonymous. Informational only. */
  u: string | null;
  /** Expiry, ms since epoch. */
  exp: number;
}

export function signPass(key: Uint8Array, pass: Pass): string {
  return sign(key, "pass", { v: pass.v, p: pass.p, u: pass.u, exp: pass.exp });
}

export function verifyPass(key: Uint8Array, token: string, now: number): Pass | null {
  const v = open(key, "pass", token, now);
  if (!v || typeof v.v !== "string" || typeof v.p !== "string") return null;
  if (v.u !== null && typeof v.u !== "string") return null;
  return { v: v.v, p: v.p, u: v.u, exp: v.exp as number };
}

export interface Unlock {
  /** Page id. */
  p: string;
  /** `passwordFingerprint` of the page's password hash when unlocked. */
  f: string;
  exp: number;
}

/**
 * Short digest of a page's `password_hash`. Unlocks carry it, and the server
 * drops any whose fingerprint no longer matches, so changing the password (or
 * the visibility) revokes earlier unlocks (core/permissions.ts › Actor).
 */
export function passwordFingerprint(passwordHash: string): string {
  return createHash("sha256")
    .update(passwordHash, "utf8")
    .digest()
    .subarray(0, 12)
    .toString("base64url");
}

export function signUnlock(key: Uint8Array, unlock: Unlock): string {
  return sign(key, "unlock", { p: unlock.p, f: unlock.f, exp: unlock.exp });
}

export function verifyUnlock(key: Uint8Array, token: string, now: number): Unlock | null {
  const v = open(key, "unlock", token, now);
  if (!v || typeof v.p !== "string" || typeof v.f !== "string") return null;
  return { p: v.p, f: v.f, exp: v.exp as number };
}
