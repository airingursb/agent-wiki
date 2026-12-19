import type { Clock } from "../store/tx.js";
import { FixedWindowLimiter } from "./rate-limit.js";

/**
 * Failed sign-ins per handle: 10 per 15 minutes (§9.8). One instance per app,
 * shared by `/api/v1/auth/login` and the `/login` form, so neither is a way
 * around the other.
 */
export function loginLimiter(clock?: Clock): FixedWindowLimiter {
  return new FixedWindowLimiter({ limit: 10, windowMs: 15 * 60 * 1000 }, clock);
}
