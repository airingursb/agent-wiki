/**
 * Page management commands (§10.2, #35): share, grant, ungrant, mv, delete,
 * restore. They map onto `PATCH /pages/:id`, the grant routes, `DELETE
 * /pages/:id` and `POST /pages/:id/restore` (hard rule 1); every page
 * argument goes through `resolvePage` (hard rule 3).
 */
import { AwikiError } from "@awiki/core";
import type { Page, Visibility } from "../api-types.js";
import { VISIBILITIES } from "../api-types.js";
import { boolFlag, type ParsedArgs, stringFlag } from "../args.js";
import { type Ctx, emit, type Output } from "../context.js";
import { type Person, pageOut, personOut } from "../marked.js";
import { resolvePage } from "../target.js";

type ManagedPage = Page & { link_edit?: boolean; deleted_at?: number | null };

const usage = (field: string, message: string, hint?: string) =>
  new AwikiError("invalid_argument", message, {
    ...(hint ? { hint } : {}),
    details: { field, reason: "invalid" },
  });

/** `@alice` and `alice` both name the handle; `usr_…` ids pass through. */
function userRef(raw: string | undefined): string {
  const ref = raw?.replace(/^@/, "") ?? "";
  if (!ref) {
    throw new AwikiError("invalid_argument", "Which user? Pass a handle (alice or @alice).", {
      details: { field: "user", reason: "missing" },
    });
  }
  return ref;
}

// share --------------------------------------------------------------------------

export const SHARE_FLAGS = { visibility: "string", password: "string", link: "string" } as const;

export async function share(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const visibility = stringFlag(args, "visibility");
  const password = stringFlag(args, "password");
  const link = stringFlag(args, "link");
  if (visibility !== undefined && !VISIBILITIES.includes(visibility as Visibility)) {
    throw usage("visibility", `--visibility must be one of ${VISIBILITIES.join(", ")}.`);
  }
  if (link !== undefined && link !== "read" && link !== "edit") {
    throw usage("link", "--link must be read or edit.");
  }
  if (password !== undefined && visibility !== undefined && visibility !== "password") {
    throw usage("password", "--password only goes with --visibility password.");
  }
  if (visibility === undefined && password === undefined && link === undefined) {
    throw new AwikiError("invalid_argument", "Nothing to change.", {
      hint: "Pass --visibility, --password or --link. See `awiki share --help`.",
      details: { field: "visibility", reason: "missing" },
    });
  }
  const body: Record<string, unknown> = {};
  // A password always means a password page, so --password alone is enough.
  if (visibility !== undefined || password !== undefined)
    body.visibility = visibility ?? "password";
  if (password !== undefined) body.password = password;
  if (link !== undefined) body.link_edit = link === "edit";

  const t = await resolvePage(ctx, args.positionals[0], stringFlag(args, "server"));
  const res = await t.client.request<ManagedPage>("PATCH", `/pages/${t.page}`, {
    body,
    idempotent: true,
  });
  const p = res.body;
  const human = `${p.address}  ${p.visibility}${p.link_edit ? "  (anyone who can read can edit)" : ""}  ${p.url}`;
  return emit(ctx, { page: pageOut(p) }, human);
}

// grant / ungrant ----------------------------------------------------------------

export const GRANT_FLAGS = { scope: "string" } as const;

export async function grant(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const scope = stringFlag(args, "scope");
  if (scope !== "read" && scope !== "edit") {
    throw usage(
      "scope",
      "--scope read or --scope edit is required.",
      "awiki grant <page> <user> --scope read|edit",
    );
  }
  const user = userRef(args.positionals[1]);
  const t = await resolvePage(ctx, args.positionals[0], stringFlag(args, "server"));
  const res = await t.client.request<{ user: Person; scope: string; granted_by: Person }>(
    "PUT",
    `/pages/${t.page}/grants/${encodeURIComponent(user)}`,
    { body: { scope }, idempotent: true },
  );
  return emit(
    ctx,
    {
      page: t.page,
      grant: {
        ...res.body,
        user: personOut(res.body.user),
        granted_by: personOut(res.body.granted_by),
      },
    },
    `granted ${scope} on ${t.page} to @${res.body.user.handle}`,
  );
}

export const UNGRANT_FLAGS = {} as const;

export async function ungrant(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const user = userRef(args.positionals[1]);
  const t = await resolvePage(ctx, args.positionals[0], stringFlag(args, "server"));
  await t.client.request("DELETE", `/pages/${t.page}/grants/${encodeURIComponent(user)}`, {
    idempotent: true,
  });
  // Removing a grant that isn't there succeeds too, so this is safe to retry.
  return emit(ctx, { page: t.page, user, removed: true }, `@${user} has no grant on ${t.page} now`);
}

// mv -----------------------------------------------------------------------------

export const MV_FLAGS = { slug: "string", space: "string" } as const;

export async function mv(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const slug = stringFlag(args, "slug");
  const space = stringFlag(args, "space");
  if (slug === undefined && space === undefined) {
    throw new AwikiError("invalid_argument", "Nothing to change.", {
      hint: "Pass --slug, --space or both. The old address keeps working as an alias.",
      details: { field: "slug", reason: "missing" },
    });
  }
  const t = await resolvePage(ctx, args.positionals[0], stringFlag(args, "server"));
  const body: Record<string, unknown> = {};
  if (slug !== undefined) body.slug = slug;
  if (space !== undefined) body.space = space;
  const res = await t.client.request<ManagedPage>("PATCH", `/pages/${t.page}`, {
    body,
    idempotent: true,
  });
  return emit(ctx, { page: pageOut(res.body) }, `moved to ${res.body.address}  ${res.body.url}`);
}

// delete / restore ---------------------------------------------------------------

export const DELETE_FLAGS = { yes: "boolean" } as const;

export async function deleteCommand(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  if (!boolFlag(args, "yes")) {
    throw new AwikiError("invalid_argument", "Deleting a page needs --yes.", {
      hint: "The page can be restored for 30 days with `awiki restore <page>`.",
      next: [`awiki delete ${args.positionals[0] ?? "<page>"} --yes`],
      details: { field: "yes", reason: "missing" },
    });
  }
  const t = await resolvePage(ctx, args.positionals[0], stringFlag(args, "server"));
  const res = await t.client.request<ManagedPage>("DELETE", `/pages/${t.page}`, {
    idempotent: true,
  });
  const deletedAt = res.body.deleted_at ?? ctx.io.now();
  const purgeAt = deletedAt + 30 * 24 * 60 * 60 * 1000;
  return emit(
    ctx,
    {
      page: pageOut(res.body),
      deleted_at: deletedAt,
      purge_at: purgeAt,
      next: [`awiki restore ${t.page}`],
    },
    `deleted ${t.page}; restore it before ${new Date(purgeAt).toISOString().slice(0, 10)} with \`awiki restore ${t.page}\``,
  );
}

export const RESTORE_FLAGS = {} as const;

export async function restore(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const t = await resolvePage(ctx, args.positionals[0], stringFlag(args, "server"));
  const res = await t.client.request<ManagedPage>("POST", `/pages/${t.page}/restore`, {
    idempotent: true,
  });
  return emit(ctx, { page: pageOut(res.body) }, `restored ${res.body.address}  ${res.body.url}`);
}
