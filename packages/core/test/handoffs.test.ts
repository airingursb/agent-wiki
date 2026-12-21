import { describe, expect, it } from "vitest";
import {
  canTransition,
  effectiveState,
  HANDOFF_STATES,
  HANDOFF_TIMING,
  type HandoffAction,
  type HandoffClock,
  type HandoffState,
  isClaimant,
  isOpen,
  mayClaimFrom,
  reservedUntil,
} from "../src/handoffs.js";
import {
  type Actor,
  canClaimHandoff,
  canEdit,
  canHandOff,
  canRead,
  GRANT_SCOPES,
  handoffClaimDenial,
  handoffDenial,
  type PageAccess,
  SPACE_ROLES,
  TOKEN_SCOPES,
  type TokenScope,
  USER_ROLES,
  VISIBILITIES,
} from "../src/permissions.js";

const ME = "usr_me0000000000";
const OTHER = "usr_other0000000";
const T0 = 1_766_000_000_000;
const { firstClaimMs, leaseMs, pendingMs } = HANDOFF_TIMING;

function page(over: Partial<PageAccess> = {}): PageAccess {
  return {
    id: "pg_page00000000",
    spaceId: "sp_space0000000",
    ownerId: ME,
    visibility: "private",
    linkEdit: false,
    deleted: false,
    spaceRole: null,
    grant: null,
    ...over,
  };
}
const anon: Actor = { kind: "anonymous", unlocked: [] };
const user = (userId = ME, role: "admin" | "member" | "visitor" = "member"): Actor => ({
  kind: "user",
  userId,
  role,
  token: null,
  unlocked: [],
});
const viaToken = (scopes: TokenScope[], userId = ME): Actor => ({
  kind: "user",
  userId,
  role: "member",
  token: { id: "tk_token00000000", scopes, spaceId: null },
  unlocked: [],
});

describe("effectiveState", () => {
  const clock = (state: HandoffState, leaseUntil: number | null = null): HandoffClock => ({
    state,
    leaseUntil,
    createdAt: T0,
    expiresAt: T0 + pendingMs,
  });
  it.each<[string, HandoffClock, number, HandoffState]>([
    ["new handoff", clock("pending"), T0, "pending"],
    ["pending just before expiry", clock("pending"), T0 + pendingMs - 1, "pending"],
    ["pending at expiry", clock("pending"), T0 + pendingMs, "expired"],
    ["claim inside its lease", clock("claimed", T0 + leaseMs), T0 + leaseMs - 1, "claimed"],
    ["claim at the end of its lease", clock("claimed", T0 + leaseMs), T0 + leaseMs, "pending"],
    ["working inside its lease", clock("working", T0 + 2 * leaseMs), T0 + leaseMs, "working"],
    ["working past its lease", clock("working", T0 + leaseMs), T0 + leaseMs + 1, "pending"],
    ["claim without a lease", clock("claimed", null), T0, "pending"],
    ["lapsed claim past expiry", clock("working", T0 + leaseMs), T0 + pendingMs, "expired"],
    ["live claim past expiry", clock("working", T0 + pendingMs + 5), T0 + pendingMs, "working"],
    ["done stays done", clock("done"), T0 + 10 * pendingMs, "done"],
    ["failed stays failed", clock("failed"), T0 + 10 * pendingMs, "failed"],
    ["stored expired", clock("expired"), T0, "expired"],
  ])("%s", (_n, h, now, want) => {
    expect(effectiveState(h, now)).toBe(want);
  });

  it("only pending, claimed and working are open", () => {
    expect(HANDOFF_STATES.filter(isOpen)).toEqual(["pending", "claimed", "working"]);
  });
});

describe("canTransition (§11.5 state diagram)", () => {
  const allowed: Record<HandoffAction, HandoffState[]> = {
    claim: ["pending"],
    working: ["claimed", "working"],
    done: ["claimed", "working"],
    failed: ["claimed", "working"],
  };
  for (const [action, from] of Object.entries(allowed) as [HandoffAction, HandoffState[]][]) {
    it(`${action} only from ${from.join(", ")}`, () => {
      expect(HANDOFF_STATES.filter((s) => canTransition(s, action))).toEqual(from);
    });
  }
});

describe("first claim goes to the publishing session (D21)", () => {
  const h = { targetSession: "sess-a", createdAt: T0 };
  it("reserves the handoff for two minutes", () => {
    expect(reservedUntil(h, T0)).toBe(T0 + firstClaimMs);
    expect(reservedUntil(h, T0 + firstClaimMs - 1)).toBe(T0 + firstClaimMs);
    expect(reservedUntil(h, T0 + firstClaimMs)).toBeNull();
  });
  it("lets only that session claim inside the window", () => {
    expect(mayClaimFrom(h, "sess-a", T0)).toBe(true);
    expect(mayClaimFrom(h, "sess-b", T0)).toBe(false);
    expect(mayClaimFrom(h, null, T0)).toBe(false);
    expect(mayClaimFrom(h, "sess-b", T0 + firstClaimMs)).toBe(true);
    expect(mayClaimFrom(h, null, T0 + firstClaimMs)).toBe(true);
  });
  it("reserves nothing when no session was recorded", () => {
    const none = { targetSession: null, createdAt: T0 };
    expect(reservedUntil(none, T0)).toBeNull();
    expect(mayClaimFrom(none, "anything", T0)).toBe(true);
  });
});

describe("isClaimant", () => {
  it("matches the claiming token, or browser to browser", () => {
    expect(isClaimant("tk_a", "tk_a")).toBe(true);
    expect(isClaimant("tk_a", "tk_b")).toBe(false);
    expect(isClaimant("tk_a", null)).toBe(false);
    expect(isClaimant(null, "tk_a")).toBe(false);
    expect(isClaimant(null, null)).toBe(true);
  });
});

describe("handoffDenial (who may create)", () => {
  it.each<[string, Actor, PageAccess, ReturnType<typeof handoffDenial>]>([
    ["owner", user(), page(), null],
    ["space editor", user(OTHER), page({ spaceRole: "editor" }), null],
    ["edit grant", user(OTHER), page({ grant: "edit" }), null],
    ["reader only", user(OTHER), page({ grant: "read" }), { code: "forbidden", need: "edit" }],
    [
      "anonymous on a public page",
      anon,
      page({ visibility: "public" }),
      { code: "forbidden", need: "edit" },
    ],
    ["cannot read", user(OTHER), page(), { code: "not_found" }],
    ["deleted page", user(), page({ deleted: true }), { code: "gone" }],
    ["token with comment, no write", viaToken(["read", "comment"]), page(), null],
    [
      "token without comment",
      viaToken(["read", "write"]),
      page(),
      { code: "forbidden", need: "comment", reason: "scope" },
    ],
  ])("%s", (_n, a, p, want) => {
    expect(handoffDenial(a, p)).toEqual(want);
    expect(canHandOff(a, p)).toBe(want === null);
  });
});

describe("handoffClaimDenial (who may claim and update)", () => {
  const notTarget = { code: "forbidden", need: "handoff", reason: "not_target" } as const;
  it.each<[string, Actor, PageAccess, string, ReturnType<typeof handoffClaimDenial>]>([
    ["target in a browser", user(), page(), ME, null],
    ["target's token with comment", viaToken(["read", "comment"]), page(), ME, null],
    [
      "target's token without comment",
      viaToken(["read", "write"]),
      page(),
      ME,
      { code: "forbidden", need: "comment", reason: "scope" },
    ],
    ["someone else who can edit", user(OTHER), page({ spaceRole: "admin" }), ME, notTarget],
    ["anonymous on a public page", anon, page({ visibility: "public" }), ME, notTarget],
    ["target who lost read access", user(), page({ ownerId: OTHER }), ME, { code: "not_found" }],
    ["deleted page", user(), page({ deleted: true }), ME, { code: "gone" }],
  ])("%s", (_n, a, p, target, want) => {
    expect(handoffClaimDenial(a, p, target)).toEqual(want);
    expect(canClaimHandoff(a, p, target)).toBe(want === null);
  });
});

describe("handoff predicates over every combination", () => {
  const actors: Actor[] = [anon];
  for (const role of USER_ROLES) {
    actors.push(user(ME, role));
    for (const scopes of [[], ["read"], ["read", "comment"], [...TOKEN_SCOPES]] as TokenScope[][]) {
      actors.push({ ...viaToken(scopes), role });
    }
  }
  const pages: PageAccess[] = [];
  for (const visibility of VISIBILITIES)
    for (const ownerId of [ME, OTHER])
      for (const spaceRole of [null, ...SPACE_ROLES])
        for (const grant of [null, ...GRANT_SCOPES])
          for (const linkEdit of [false, true])
            for (const deleted of [false, true])
              pages.push(page({ visibility, ownerId, spaceRole, grant, linkEdit, deleted }));

  it("never hands off or claims without read access", () => {
    for (const a of actors)
      for (const p of pages) {
        if (canHandOff(a, p) || canClaimHandoff(a, p, ME)) expect(canRead(a, p)).toBe(true);
      }
  });

  it("creating needs what editing needs, except the write scope", () => {
    const writeToo = (a: Actor): Actor =>
      a.kind === "user" && a.token
        ? { ...a, token: { ...a.token, scopes: [...a.token.scopes, "write"] } }
        : a;
    for (const a of actors)
      for (const p of pages) {
        if (canHandOff(a, p)) expect(canEdit(writeToo(a), p)).toBe(true);
      }
  });

  it("claiming is only ever for the target user", () => {
    for (const a of actors)
      for (const p of pages) {
        expect(canClaimHandoff(a, p, OTHER)).toBe(false);
      }
  });
});
