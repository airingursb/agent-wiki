/**
 * Loading a page for a request and turning a permission denial into the
 * error the API returns (§12.9). Every page route goes through `loadPage`, so
 * access is decided only by the denials in `core/permissions.ts` (hard rule 6).
 */
import {
  type Actor,
  AwikiError,
  type Denial,
  editDenial,
  isId,
  type ManageAction,
  manageDenial,
  type PageAccess,
  readDenial,
  type VersionRef,
} from "@awiki/core";
import type { PagesTable, VersionsTable } from "../db/schema.js";
import type { Ctx } from "../store/context.js";
import { loadPageAccess } from "../store/pages.js";
import { getVersion, getVersionByNumber } from "../store/versions.js";

/** Soft-deleted pages are purged after 30 days (§18.4). */
export const PURGE_AFTER_MS = 30 * 24 * 60 * 60 * 1000;

export type Need = "read" | "edit" | "manage";

export interface LoadedPage {
  page: PagesTable;
  access: PageAccess;
}

/** The page, or the error for why the actor can't have it. */
export async function loadPage(
  ctx: Ctx,
  actor: Actor,
  pageId: string,
  need: Need,
  o: { action?: ManageAction; allowDeleted?: boolean } = {},
): Promise<LoadedPage> {
  const loaded = isId("page", pageId) ? await loadPageAccess(ctx, actor, pageId) : null;
  if (!loaded) throw notFound(pageId);
  const denial =
    need === "read"
      ? readDenial(actor, loaded.access)
      : need === "edit"
        ? editDenial(actor, loaded.access)
        : manageDenial(actor, loaded.access, o.action ?? "settings", {
            allowDeleted: o.allowDeleted ?? false,
          });
  if (denial) throw denialError(denial, loaded.page);
  return loaded;
}

export function notFound(pageId: string): AwikiError {
  return new AwikiError("not_found", `No page ${pageId} that you can read.`, {
    hint: "Check the id or address. If the page is private, ask its owner to share it, or sign in with `awiki login <url>`.",
  });
}

export function denialError(denial: Denial, page: PagesTable): AwikiError {
  switch (denial.code) {
    case "not_found":
      return notFound(page.id);
    case "gone": {
      const deletedAt = page.deleted_at ?? 0;
      return new AwikiError("gone", `${page.id} was deleted.`, {
        hint: "Restore it within 30 days of deletion.",
        next: [`awiki restore ${page.id}`],
        details: { deleted_at: deletedAt, purge_at: deletedAt + PURGE_AFTER_MS },
      });
    }
    case "forbidden": {
      const details: Record<string, unknown> = { need: denial.need };
      if (denial.reason) details.reason = denial.reason;
      if (denial.reason === "password_required") {
        return new AwikiError("forbidden", `${page.id} is password-protected.`, {
          hint: `Unlock it: \`awiki get ${page.id} --password <password>\`.`,
          next: [`awiki get ${page.id} --password <password>`],
          details,
        });
      }
      if (denial.reason === "scope") {
        return new AwikiError("forbidden", `This token lacks the \`${denial.need}\` scope.`, {
          hint: `Create a token that includes ${denial.need} (\`awiki token create --scopes …\`), or sign in with \`awiki login <url>\`.`,
          details,
        });
      }
      return new AwikiError("forbidden", `You can't ${denial.need} ${page.id}.`, {
        hint:
          denial.need === "edit"
            ? "Ask the page's owner for edit access (`awiki grant <page> <you> --scope edit`)."
            : "Only the page's owner, space admins and moderators can do this.",
        details,
      });
    }
  }
}

/** `3`, `v3` or `v_…` (D12), as in `?version=` and `?from=`. */
export function parseVersionSelector(raw: string, field = "version"): VersionRef {
  const m = /^v?([1-9][0-9]{0,8})$/.exec(raw);
  if (m) return { number: Number(m[1]) };
  if (isId("version", raw)) return { id: raw };
  throw new AwikiError("invalid_argument", `"${raw}" is not a version.`, {
    hint: "Use a number (3), v3, or a version id (v_…).",
    details: { field, reason: "pattern" },
  });
}

/** The version a selector names on this page, the live one when absent. */
export async function resolveVersion(
  ctx: Ctx,
  page: PagesTable,
  ref: VersionRef | undefined,
): Promise<VersionsTable> {
  const v = !ref
    ? page.live_version_id
      ? await getVersion(ctx, page.live_version_id)
      : undefined
    : "number" in ref
      ? await getVersionByNumber(ctx, page.id, ref.number)
      : await getVersion(ctx, ref.id);
  if (!v || v.page_id !== page.id) {
    const label = !ref
      ? "live version"
      : "number" in ref
        ? `version ${ref.number}`
        : `version ${ref.id}`;
    throw new AwikiError("not_found", `${page.id} has no ${label}.`, {
      hint: "List versions with `awiki versions <page>`.",
      next: [`awiki versions ${page.id} --json`],
    });
  }
  return v;
}
