/** `Denial` from core/permissions.ts → the HTTP error of §12.9. */
import { AwikiError, type Denial } from "@awiki/core";
import type { PagesTable } from "../db/schema.js";

/** Soft-deleted pages are purged after 30 days (§18.4). */
export const PURGE_AFTER_MS = 30 * 24 * 60 * 60 * 1000;

export function denialError(
  denial: Denial,
  page: Pick<PagesTable, "id" | "deleted_at">,
): AwikiError {
  switch (denial.code) {
    case "not_found":
      return new AwikiError("not_found", `No page ${page.id} that you can see.`, {
        hint: "Check the id, or ask the owner to share the page with you.",
      });
    case "gone": {
      const deletedAt = page.deleted_at ?? 0;
      return new AwikiError("gone", `Page ${page.id} is deleted.`, {
        hint: "Restore it within 30 days of deletion.",
        next: [`awiki restore ${page.id}`],
        details: { deleted_at: deletedAt, purge_at: deletedAt + PURGE_AFTER_MS },
      });
    }
    default: {
      const details: Record<string, unknown> = { need: denial.need };
      if (denial.reason) details.reason = denial.reason;
      const message =
        denial.reason === "password_required"
          ? "This page is protected by a password."
          : denial.reason === "scope"
            ? `This token lacks the \`${denial.need}\` scope.`
            : `You need ${denial.need} access to this page.`;
      const hint =
        denial.reason === "password_required"
          ? `Unlock it: \`awiki get ${page.id} --password <password>\`.`
          : denial.reason === "scope"
            ? `Use a token with the ${denial.need} scope.`
            : "Ask the owner for access.";
      return new AwikiError("forbidden", message, { hint, details });
    }
  }
}
