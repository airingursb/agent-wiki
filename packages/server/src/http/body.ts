import { AwikiError } from "@awiki/core";
import type { Context } from "hono";

function invalid(field: string, message: string, reason = "invalid"): AwikiError {
  return new AwikiError("invalid_argument", message, { details: { field, reason } });
}

/** Parses a JSON object body; an absent body is `{}` when `optional`. */
export async function jsonBody(
  c: Context,
  options: { optional?: boolean } = {},
): Promise<Record<string, unknown>> {
  const text = await c.req.text();
  if (text.trim() === "") {
    if (options.optional) return {};
    throw invalid("body", "A JSON body is required.", "missing");
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw invalid("body", "The body is not valid JSON.");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalid("body", "The body must be a JSON object.");
  }
  return value as Record<string, unknown>;
}

export const field = {
  string<O extends { min?: number; max: number; optional?: boolean }>(
    body: Record<string, unknown>,
    name: string,
    o: O,
  ): O extends { optional: true } ? string | undefined : string {
    const v = body[name];
    if (v === undefined || v === null) {
      if (o.optional) return undefined as never;
      throw invalid(name, `\`${name}\` is required.`, "missing");
    }
    if (typeof v !== "string" || v.length < (o.min ?? 1) || v.length > o.max) {
      throw invalid(name, `\`${name}\` must be a string of ${o.min ?? 1}–${o.max} characters.`);
    }
    return v as never;
  },
  stringArray(
    body: Record<string, unknown>,
    name: string,
    o: { optional?: boolean; max?: number } = {},
  ) {
    const v = body[name];
    if (v === undefined || v === null) {
      if (o.optional) return undefined;
      throw invalid(name, `\`${name}\` is required.`, "missing");
    }
    if (!Array.isArray(v) || v.some((x) => typeof x !== "string") || v.length > (o.max ?? 50)) {
      throw invalid(name, `\`${name}\` must be an array of strings.`);
    }
    return v as string[];
  },
  /** A timestamp in ms, or null. */
  timestampOrNull(body: Record<string, unknown>, name: string) {
    const v = body[name];
    if (v === undefined || v === null) return null;
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) {
      throw invalid(name, `\`${name}\` must be milliseconds since the epoch, or null.`);
    }
    return v;
  },
};

/** `?limit=` (1–200, default 50) and `?cursor=` (opaque, from `encodeCursor`). */
export function pageQuery<T>(c: Context): { limit: number; cursor: T | undefined } {
  const rawLimit = c.req.query("limit");
  const limit = rawLimit === undefined ? 50 : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw invalid("limit", "`limit` must be an integer from 1 to 200.");
  }
  const raw = c.req.query("cursor");
  if (raw === undefined || raw === "") return { limit, cursor: undefined };
  try {
    if (raw.length > 1024) throw new Error("long");
    return { limit, cursor: JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as T };
  } catch {
    throw invalid("cursor", "`cursor` is not one this server issued.");
  }
}

export function encodeCursor(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}
