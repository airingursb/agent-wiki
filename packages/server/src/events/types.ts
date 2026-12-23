import { AwikiError } from "@awiki/core";

/** Event types in the outbox (§15.1, `EventType` in the API, D37). */
export const EVENT_TYPES = [
  "page.created",
  "page.published",
  "page.updated",
  "page.deleted",
  "page.restored",
  "comment.created",
  "comment.edited",
  "comment.deleted",
  "thread.resolved",
  "thread.reopened",
  "reaction.added",
  "reaction.removed",
  "handoff.created",
  "handoff.updated",
  "access.requested",
  "access.decided",
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

const GROUPS = new Set(EVENT_TYPES.map((t) => t.split(".")[0]));

/** `?types=page.published,comment.*` → the set of types to keep, or null for all. */
export function parseTypes(raw: string | undefined): Set<string> | null {
  if (raw === undefined || raw.trim() === "") return null;
  const out = new Set<string>();
  for (const part of raw.split(",").map((p) => p.trim())) {
    const group = /^([a-z]+)\.\*$/.exec(part)?.[1];
    if (group && GROUPS.has(group)) {
      for (const t of EVENT_TYPES) if (t.startsWith(`${group}.`)) out.add(t);
    } else if ((EVENT_TYPES as readonly string[]).includes(part)) {
      out.add(part);
    } else {
      throw new AwikiError("invalid_argument", `Unknown event type "${part}" in \`types\`.`, {
        hint: `Types are ${EVENT_TYPES.join(", ")}; \`comment.*\` matches a group.`,
        details: { field: "types", reason: "invalid" },
      });
    }
  }
  return out;
}

/** Where to start: `Last-Event-ID` wins over `?after=`; null when neither is given. */
export function parseAfter(header: string | undefined, query: string | undefined): number | null {
  const raw = header ?? query;
  if (raw === undefined) return null;
  if (!/^[0-9]{1,15}$/.test(raw)) {
    throw new AwikiError(
      "invalid_argument",
      header !== undefined
        ? "`Last-Event-ID` must be an event seq."
        : "`after` must be an event seq (a whole number).",
      { details: { field: header !== undefined ? "Last-Event-ID" : "after", reason: "pattern" } },
    );
  }
  return Number(raw);
}
