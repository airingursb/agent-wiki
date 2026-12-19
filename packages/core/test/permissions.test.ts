import { describe, expect, it } from "vitest";
import {
  type Actor,
  canCreateIn,
  canEdit,
  canManage,
  canRead,
  GRANT_SCOPES,
  type PageAccess,
  SPACE_ROLES,
  type TokenScope,
  USER_ROLES,
  VISIBILITIES,
} from "../src/permissions.js";

const ME = "usr_me0000000000";
const OTHER = "usr_other0000000";
const PAGE = "pg_page00000000";
const SPACE = "sp_space0000000";

function page(over: Partial<PageAccess> = {}): PageAccess {
  return {
    id: PAGE,
    spaceId: SPACE,
    ownerId: OTHER,
    visibility: "private",
    linkEdit: false,
    deleted: false,
    spaceRole: null,
    grant: null,
    ...over,
  };
}
const anon = (unlocked: string[] = []): Actor => ({ kind: "anonymous", unlocked });
const user = (role: "admin" | "member" | "visitor" = "member", over: Partial<Actor> = {}): Actor =>
  ({ kind: "user", userId: ME, role, token: null, unlocked: [], ...over }) as Actor;
const viaToken = (
  role: "admin" | "member" | "visitor",
  scopes: TokenScope[],
  spaceId: string | null = null,
): Actor => ({
  kind: "user",
  userId: ME,
  role,
  token: { id: "tk_token00000000", scopes, spaceId },
  unlocked: [],
});

type Row = [
  name: string,
  actor: Actor,
  page: PageAccess,
  manage: boolean,
  edit: boolean,
  read: boolean,
];

// Design §12.4 decision table, one or more rows per line of it.
const TABLE: Row[] = [
  ["owner of a private page", user(), page({ ownerId: ME }), true, true, true],
  ["deployment admin", user("admin"), page(), true, true, true],
  ["space admin", user(), page({ spaceRole: "admin" }), true, true, true],
  ["space editor", user(), page({ spaceRole: "editor" }), false, true, true],
  ["grant edit", user(), page({ grant: "edit" }), false, true, true],
  ["grant edit, visitor", user("visitor"), page({ grant: "edit" }), false, true, true],
  ["space viewer", user(), page({ spaceRole: "viewer" }), false, false, true],
  ["grant read", user(), page({ grant: "read" }), false, false, true],
  [
    "space viewer, internal + link_edit",
    user(),
    page({ spaceRole: "viewer", visibility: "internal", linkEdit: true }),
    false,
    true,
    true,
  ],
  [
    "grant read, private + link_edit (no effect)",
    user(),
    page({ grant: "read", linkEdit: true }),
    false,
    false,
    true,
  ],
  [
    "grant read, visitor, public + link_edit",
    user("visitor"),
    page({ grant: "read", visibility: "public", linkEdit: true }),
    false,
    false,
    true,
  ],
  ["member, internal", user(), page({ visibility: "internal" }), false, false, true],
  [
    "member, internal + link_edit",
    user(),
    page({ visibility: "internal", linkEdit: true }),
    false,
    true,
    true,
  ],
  [
    "member, public + link_edit",
    user(),
    page({ visibility: "public", linkEdit: true }),
    false,
    true,
    true,
  ],
  ["member, private", user(), page(), false, false, false],
  ["member, password, locked", user(), page({ visibility: "password" }), false, false, false],
  [
    "member, password, unlocked",
    user("member", { unlocked: [PAGE] }),
    page({ visibility: "password" }),
    false,
    false,
    true,
  ],
  [
    "visitor, internal (D8)",
    user("visitor"),
    page({ visibility: "internal" }),
    false,
    false,
    false,
  ],
  ["visitor, public", user("visitor"), page({ visibility: "public" }), false, false, true],
  [
    "visitor, public + link_edit",
    user("visitor"),
    page({ visibility: "public", linkEdit: true }),
    false,
    false,
    true,
  ],
  ["anonymous, public", anon(), page({ visibility: "public" }), false, false, true],
  [
    "anonymous, public + link_edit",
    anon(),
    page({ visibility: "public", linkEdit: true }),
    false,
    false,
    true,
  ],
  ["anonymous, internal", anon(), page({ visibility: "internal" }), false, false, false],
  ["anonymous, password, locked", anon(), page({ visibility: "password" }), false, false, false],
  [
    "anonymous, password, unlocked",
    anon([PAGE]),
    page({ visibility: "password" }),
    false,
    false,
    true,
  ],
  [
    "anonymous, password, other page unlocked",
    anon(["pg_other00000000"]),
    page({ visibility: "password" }),
    false,
    false,
    false,
  ],
  // Deleted pages: managers only (§12.9).
  ["owner, deleted", user(), page({ ownerId: ME, deleted: true }), true, true, true],
  [
    "space editor, deleted",
    user(),
    page({ spaceRole: "editor", deleted: true }),
    false,
    false,
    false,
  ],
  [
    "anonymous, public, deleted",
    anon(),
    page({ visibility: "public", deleted: true }),
    false,
    false,
    false,
  ],
  // Tokens narrow (§12.6).
  [
    "owner via read-only token",
    viaToken("member", ["read"]),
    page({ ownerId: ME }),
    false,
    false,
    true,
  ],
  [
    "owner via write token without read",
    viaToken("member", ["write"]),
    page({ ownerId: ME }),
    true,
    true,
    false,
  ],
  [
    "owner via token restricted to another space",
    viaToken("member", ["read", "write", "share"], "sp_elsewhere0000"),
    page({ ownerId: ME }),
    false,
    false,
    false,
  ],
  [
    "public page via token restricted to another space",
    viaToken("member", ["read"], "sp_elsewhere0000"),
    page({ visibility: "public" }),
    false,
    false,
    false,
  ],
  [
    "owner via token restricted to this space",
    viaToken("member", ["read", "write"], SPACE),
    page({ ownerId: ME }),
    true,
    true,
    true,
  ],
  [
    "deployment admin via token without admin scope",
    viaToken("admin", ["read", "write", "share"]),
    page(),
    false,
    false,
    false,
  ],
  [
    "deployment admin via token with admin scope",
    viaToken("admin", ["read", "write", "admin"]),
    page(),
    true,
    true,
    true,
  ],
];

describe("design §12.4 decision table", () => {
  it.each(TABLE)("%s", (_name, actor, p, manage, edit, read) => {
    expect({
      manage: canManage(actor, p),
      edit: canEdit(actor, p),
      read: canRead(actor, p),
    }).toEqual({ manage, edit, read });
  });
});

describe("manage actions and the share scope", () => {
  const owner = page({ ownerId: ME });
  it("a session can do both", () => {
    expect(canManage(user(), owner, "settings")).toBe(true);
    expect(canManage(user(), owner, "share")).toBe(true);
  });
  it("settings need write, share needs share", () => {
    expect(canManage(viaToken("member", ["write"]), owner, "share")).toBe(false);
    expect(canManage(viaToken("member", ["share"]), owner, "share")).toBe(true);
    expect(canManage(viaToken("member", ["share"]), owner, "settings")).toBe(false);
  });
});

describe("canCreateIn", () => {
  const personal = (ownerId: string) =>
    ({ id: SPACE, kind: "personal", ownerId, role: null }) as const;
  const team = (role: "viewer" | "editor" | "admin" | null) =>
    ({ id: SPACE, kind: "team", ownerId: OTHER, role }) as const;

  it.each([
    ["own personal space", user(), personal(ME), true],
    ["visitor's own personal space", user("visitor"), personal(ME), true],
    ["someone else's personal space", user(), personal(OTHER), false],
    ["deployment admin in someone else's personal space", user("admin"), personal(OTHER), false],
    ["team space, no role", user(), team(null), false],
    ["team space, viewer", user(), team("viewer"), false],
    ["team space, editor", user(), team("editor"), true],
    ["team space, admin", user(), team("admin"), true],
    ["anonymous", anon(), team("admin"), false],
    ["token without write", viaToken("member", ["read"]), personal(ME), false],
    [
      "token for another space",
      viaToken("member", ["write"], "sp_x00000000000"),
      team("editor"),
      false,
    ],
  ] as const)("%s → %s", (_name, actor, space, expected) => {
    expect(canCreateIn(actor, space)).toBe(expected);
  });
});

// Exhaustive enumeration of every input combination, checked against
// properties that must hold whatever the table says.
const SCOPE_SETS: (TokenScope[] | null)[] = [
  null,
  [],
  ["read"],
  ["write"],
  ["share"],
  ["read", "write"],
  ["read", "write", "share"],
  ["read", "write", "share", "admin"],
];

function* actors(): Generator<Actor> {
  for (const unlocked of [[], [PAGE]]) {
    yield anon(unlocked);
    for (const role of USER_ROLES) {
      for (const scopes of SCOPE_SETS) {
        for (const spaceId of scopes === null ? [null] : [null, SPACE, "sp_elsewhere0000"]) {
          yield {
            kind: "user",
            userId: ME,
            role,
            token: scopes === null ? null : { id: "tk_t00000000000", scopes, spaceId },
            unlocked,
          };
        }
      }
    }
  }
}

function* pages(signedIn: boolean): Generator<PageAccess> {
  for (const visibility of VISIBILITIES)
    for (const linkEdit of [false, true])
      for (const deleted of [false, true])
        for (const ownerId of signedIn ? [ME, OTHER] : [OTHER])
          for (const spaceRole of signedIn ? [null, ...SPACE_ROLES] : [null])
            for (const grant of signedIn ? [null, ...GRANT_SCOPES] : [null])
              yield {
                id: PAGE,
                spaceId: SPACE,
                ownerId,
                visibility,
                linkEdit,
                deleted,
                spaceRole,
                grant,
              };
}

function sessionOf(actor: Actor): Actor {
  return actor.kind === "user" ? { ...actor, token: null } : actor;
}

describe("properties over every combination", () => {
  const cases: [Actor, PageAccess][] = [];
  for (const a of actors()) for (const p of pages(a.kind === "user")) cases.push([a, p]);

  it("covers the whole space", () => {
    expect(cases.length).toBeGreaterThan(10_000);
  });

  it("holds for each case", () => {
    for (const [a, p] of cases) {
      const r = canRead(a, p);
      const e = canEdit(a, p);
      const m = canManage(a, p);
      const s = sessionOf(a);
      const ctx = JSON.stringify({ a, p });

      // Tokens never widen what the user's session could do.
      if (r) expect(canRead(s, p), ctx).toBe(true);
      if (e) expect(canEdit(s, p), ctx).toBe(true);
      if (m) expect(canManage(s, p), ctx).toBe(true);
      expect(canManage(a, p, "share") ? canManage(s, p, "share") : true, ctx).toBe(true);

      // Without token narrowing, manage ⇒ edit ⇒ read.
      if (canManage(s, p)) expect(canEdit(s, p), ctx).toBe(true);
      if (canEdit(s, p)) expect(canRead(s, p), ctx).toBe(true);

      // Anonymous actors never edit or manage.
      if (a.kind === "anonymous") expect(e || m, ctx).toBe(false);

      // Deleted pages are visible only to those who can manage them.
      if (p.deleted && r) expect(canManage(s, p), ctx).toBe(true);

      // Private pages: only owner, admins, space members and grantees.
      if (p.visibility === "private" && r && a.kind === "user") {
        const insider =
          p.ownerId === a.userId || a.role === "admin" || p.spaceRole !== null || p.grant !== null;
        expect(insider, ctx).toBe(true);
      }

      // Visitors never read internal pages through visibility alone (D8).
      if (a.kind === "user" && a.role === "visitor" && p.visibility === "internal" && r) {
        expect(p.ownerId === a.userId || p.spaceRole !== null || p.grant !== null, ctx).toBe(true);
      }

      // A token restricted to another space sees nothing.
      if (a.kind === "user" && a.token?.spaceId === "sp_elsewhere0000") {
        expect(r || e || m, ctx).toBe(false);
      }
    }
  });
});
