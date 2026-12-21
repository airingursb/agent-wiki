/** Arguments and errors of the handoff routes (api/openapi.yaml › handoffs, docs/errors.md). */
import { AwikiError, type HandoffAction, type HandoffState } from "@awiki/core";
import type { HandoffsTable } from "../db/schema.js";

export const MAX_NOTE = 500;
export const MAX_SESSION = 200;
export const MAX_WATCH_S = 25;

export function invalid(field: string, message: string, reason = "invalid"): AwikiError {
  return new AwikiError("invalid_argument", message, { details: { field, reason } });
}

export function onlyKeys(b: Record<string, unknown>, allowed: string[]) {
  for (const k of Object.keys(b)) {
    if (!allowed.includes(k)) throw invalid(k, `Unknown field \`${k}\`.`, "unknown");
  }
}

export function text(b: Record<string, unknown>, name: string, max: number, required = false) {
  const v = b[name];
  if (v === undefined || v === null) {
    if (required) throw invalid(name, `\`${name}\` is required.`, "missing");
    return null;
  }
  if (typeof v !== "string" || v.trim() === "" || v.length > max) {
    throw invalid(name, `\`${name}\` must be 1–${max} characters.`);
  }
  return v.trim();
}

export function handoffNotFound(id: string): AwikiError {
  return new AwikiError("not_found", `No handoff ${id} that you can see.`, {
    hint: "List the handoffs for you with `awiki handoff ls`.",
    next: ["awiki handoff ls --json"],
  });
}

export function stateConflict(row: HandoffsTable, state: HandoffState, action: HandoffAction) {
  const needs = action === "claim" ? "pending" : "claimed or working";
  return new AwikiError("conflict", `${row.id} is ${state}; ${action} needs it ${needs}.`, {
    hint:
      action === "claim"
        ? "Another watcher has it, or it is finished. Run `awiki watch` for the next one."
        : "Claim it first with `awiki watch`; a claim lapses after 10 minutes without `working`.",
    next: ["awiki watch --json"],
    details: { reason: "handoff_state", handoff: { id: row.id, state } },
  });
}
