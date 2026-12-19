import { AwikiError } from "@awiki/core";
import type { Kysely } from "kysely";
import type { Dialect } from "../db/connect.js";
import type { Database } from "../db/schema.js";

/** What every store function runs against: a connection or a transaction. */
export interface Ctx {
  q: Kysely<Database>;
  dialect: Dialect;
  now: () => number;
}

/** True for a unique / primary-key violation on either engine. */
export function isUniqueViolation(err: unknown): boolean {
  const e = err as { code?: string; message?: string } | null;
  if (!e) return false;
  if (e.code === "23505") return true; // Postgres unique_violation
  return (
    e.code === "SQLITE_CONSTRAINT_UNIQUE" ||
    e.code === "SQLITE_CONSTRAINT_PRIMARYKEY" ||
    /UNIQUE constraint failed/.test(e.message ?? "")
  );
}

export function slugTaken(what: string, name: string): AwikiError {
  return new AwikiError("conflict", `${what} "${name}" is already taken.`, {
    hint: "Choose another name.",
    details: { reason: "slug_taken", name },
  });
}

export const json = {
  parse<T>(text: string): T {
    return JSON.parse(text) as T;
  },
  stringify(value: unknown): string {
    return JSON.stringify(value);
  },
};
