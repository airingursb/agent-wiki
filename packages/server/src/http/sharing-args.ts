/** Arguments and errors of the sharing routes (api/openapi.yaml › sharing, docs/errors.md, D38). */
import { AwikiError, type Denial, type GrantScope } from "@awiki/core";
import type { Context } from "hono";
import type { AccessRequestsTable, PagesTable } from "../db/schema.js";
import { invalid, onlyKeys } from "./handoff-args.js";
import { denialError } from "./pages.js";

const MAX_BODY_CHARS = 16 * 1024;
export const MAX_NOTE = 200;
export const MAX_MESSAGE = 500;

/** A JSON object body and its raw text (for `Idempotency-Key`); `{}` when absent and not `required`. */
export async function objectBody(
  c: Context,
  allowed: string[],
  o: { required?: boolean } = {},
): Promise<{ raw: string; body: Record<string, unknown> }> {
  const raw = await c.req.text();
  if (raw.length > MAX_BODY_CHARS) {
    throw new AwikiError("payload_too_large", "The request body is too large.", {
      details: { limit: MAX_BODY_CHARS, size: raw.length },
    });
  }
  if (raw.trim() === "") {
    if (o.required) throw invalid("body", "A JSON body is required.", "missing");
    return { raw, body: {} };
  }
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    throw invalid("body", "The body is not valid JSON.");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw invalid("body", "The body must be a JSON object.");
  }
  const b = body as Record<string, unknown>;
  onlyKeys(b, allowed);
  return { raw, body: b };
}

/** `read` or `edit`; `fallback` when absent. */
export function scopeArg<F extends GrantScope | null>(
  b: Record<string, unknown>,
  fallback: F,
): GrantScope | F {
  const v = b.scope;
  if (v === undefined || v === null) return fallback;
  if (v !== "read" && v !== "edit") throw invalid("scope", "`scope` must be read or edit.");
  return v;
}

/** A whole number from `min` to `max`; `fallback` when absent. */
export function intArg(
  b: Record<string, unknown>,
  name: string,
  o: { min: number; max: number; fallback: number },
): number {
  const v = b[name];
  if (v === undefined || v === null) return o.fallback;
  if (typeof v !== "number" || !Number.isInteger(v) || v < o.min || v > o.max) {
    throw invalid(name, `\`${name}\` must be a whole number from ${o.min} to ${o.max}.`);
  }
  return v;
}

/** Text up to `max` characters, kept as written; null when absent or empty. */
export function textArg(b: Record<string, unknown>, name: string, max: number): string | null {
  const v = b[name];
  if (v === undefined || v === null) return null;
  if (typeof v !== "string" || v.length > max) {
    throw invalid(name, `\`${name}\` must be a string of at most ${max} characters.`);
  }
  return v.trim() === "" ? null : v;
}

/**
 * The one answer for every share link that can't be redeemed: unknown,
 * revoked, used up, expired, on a deleted page or outside the token's space.
 */
export function deadShareLink(): AwikiError {
  return new AwikiError("not_found", "This share link doesn't work.", {
    hint: "It may have been used up, expired or revoked. Ask whoever sent it for a new one.",
  });
}

export function shareLinkNotFound(id: string): AwikiError {
  return new AwikiError("not_found", `No share link ${id} that you can manage.`, {
    hint: "List a page's links with `awiki share-link ls <page>`.",
  });
}

export function accessRequestNotFound(id: string): AwikiError {
  return new AwikiError("not_found", `No access request ${id} that you can decide.`, {
    hint: "List the requests on pages you manage with `awiki access pending`.",
    next: ["awiki access pending --json"],
  });
}

/**
 * A manage denial on an object only managers may see (a link, a request):
 * a missing token scope is a 403, everything else the object's own 404, so
 * readers of the page don't learn it exists.
 */
export function managedObjectError(denial: Denial, page: PagesTable, missing: AwikiError) {
  return denial.code === "forbidden" && denial.reason === "scope"
    ? denialError(denial, page)
    : missing;
}

export function alreadyHasAccess(pageId: string, level: "read" | "edit" | "manage"): AwikiError {
  return new AwikiError("conflict", `You can already ${level} ${pageId}.`, {
    hint: "There is nothing to ask for; open the page.",
    next: [`awiki open ${pageId}`],
    details: { reason: "already_has_access", level },
  });
}

export function accessRequestDecided(row: Pick<AccessRequestsTable, "id" | "state">): AwikiError {
  return new AwikiError("conflict", `${row.id} is already ${row.state}.`, {
    hint: "Someone decided it first. List what is still pending with `awiki access pending`.",
    next: ["awiki access pending --json"],
    details: { reason: "access_request_decided", request: { id: row.id, state: row.state } },
  });
}

export function scopeForbidden(scope: string): AwikiError {
  return new AwikiError("forbidden", `This token lacks the \`${scope}\` scope.`, {
    hint: `Create a token with --scopes including ${scope}, or sign in with \`awiki login <url>\`.`,
    details: { need: scope, reason: "scope" },
  });
}
