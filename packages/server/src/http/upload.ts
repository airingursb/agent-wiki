import { AwikiError } from "@awiki/core";
import type { Context } from "hono";
import { mib } from "./space-quota.js";

/** A raw file body, refused unread when its declared size is over the limit. */
export async function readUpload(c: Context, limit: number): Promise<Uint8Array> {
  const tooLarge = (size: number) =>
    new AwikiError("payload_too_large", `The file is ${mib(size)}; the limit is ${mib(limit)}.`, {
      hint: "Compress it, or link to a copy hosted elsewhere.",
      details: { limit, size },
    });
  const length = Number(c.req.header("Content-Length") ?? "0");
  if (length > limit) throw tooLarge(length);
  const bytes = new Uint8Array(await c.req.arrayBuffer());
  if (bytes.length > limit) throw tooLarge(bytes.length);
  return bytes;
}
