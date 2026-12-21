/**
 * Handoff states and timing (design §11.5, D21, D36). Pure rules, no I/O: the
 * server stores what last happened and calls `effectiveState` whenever it reads
 * a handoff, so expiry needs no background job (D36).
 *
 * Who may create or claim a handoff is a permission and lives in
 * `permissions.ts` (`handoffDenial`, `handoffClaimDenial`).
 */

export const HANDOFF_STATES = [
  "pending",
  "claimed",
  "working",
  "done",
  "failed",
  "expired",
] as const;
export type HandoffState = (typeof HANDOFF_STATES)[number];

/** States that still need an agent; a thread has at most one handoff in them. */
export const OPEN_HANDOFF_STATES = ["pending", "claimed", "working"] as const;

export const HANDOFF_TIMING = {
  /** The session that published the live version claims first, for this long (D21). */
  firstClaimMs: 2 * 60_000,
  /** A claim lapses back to `pending` this long after the last claim or `working` update. */
  leaseMs: 10 * 60_000,
  /** A handoff nobody finishes expires this long after it was created. */
  pendingMs: 7 * 24 * 60 * 60_000,
} as const;

/** What the server stores about a handoff's progress. */
export interface HandoffClock {
  state: HandoffState;
  /** End of the current claim; null when unclaimed. */
  leaseUntil: number | null;
  createdAt: number;
  /** `createdAt + pendingMs`. */
  expiresAt: number;
}

/**
 * The state a reader sees at `now`: a claim whose lease ran out is `pending`
 * again, and an unfinished handoff past `expiresAt` is `expired`. Finished
 * states never change.
 */
export function effectiveState(h: HandoffClock, now: number): HandoffState {
  let state = h.state;
  if (
    (state === "claimed" || state === "working") &&
    (h.leaseUntil === null || now >= h.leaseUntil)
  ) {
    state = "pending";
  }
  if (state === "pending" && now >= h.expiresAt) return "expired";
  return state;
}

export function isOpen(state: HandoffState): boolean {
  return (OPEN_HANDOFF_STATES as readonly string[]).includes(state);
}

export type HandoffAction = "claim" | "working" | "done" | "failed";

/**
 * Whether `action` is allowed from the effective `state` (§11.5 state diagram):
 * claim from `pending`; working, done and failed from `claimed` or `working`.
 * A refused transition is `409 conflict` with `reason: "handoff_state"`.
 */
export function canTransition(state: HandoffState, action: HandoffAction): boolean {
  if (action === "claim") return state === "pending";
  return state === "claimed" || state === "working";
}

/**
 * Until when only `targetSession` may claim (D21), or null when anyone of the
 * target user may: no session was recorded, or the first-claim window is over.
 */
export function reservedUntil(
  h: { targetSession: string | null; createdAt: number },
  now: number,
): number | null {
  if (h.targetSession === null) return null;
  const until = h.createdAt + HANDOFF_TIMING.firstClaimMs;
  return now < until ? until : null;
}

/**
 * Whether a watcher running in `session` may claim now, as far as the
 * first-claim window goes. Refused claims are `409 conflict` with
 * `reason: "handoff_reserved"` and `until`.
 */
export function mayClaimFrom(
  h: { targetSession: string | null; createdAt: number },
  session: string | null,
  now: number,
): boolean {
  return reservedUntil(h, now) === null || session === h.targetSession;
}

/**
 * Whether the request comes from the claim's holder: the same token, or a
 * browser session when it was claimed from one (`claimedByToken` null).
 * Anyone else is `409 conflict` with `reason: "handoff_claimed_elsewhere"`.
 */
export function isClaimant(claimedByToken: string | null, requestToken: string | null): boolean {
  return claimedByToken === requestToken;
}
