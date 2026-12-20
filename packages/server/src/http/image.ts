import { AwikiError } from "@awiki/core";
import type { Context } from "hono";

/** Image types accepted for profile pictures (D33), recognised by their first bytes. */
export type ImageType = "image/png" | "image/jpeg" | "image/webp";

export const MAX_AVATAR_BYTES = 1024 * 1024;

const starts = (b: Uint8Array, sig: number[], at = 0) =>
  b.length >= at + sig.length && sig.every((x, i) => b[at + i] === x);

/** The type from the bytes themselves; null for anything else (SVG, GIF, HTML, …). */
export function sniffImage(bytes: Uint8Array): ImageType | null {
  if (starts(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (starts(bytes, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (starts(bytes, [0x52, 0x49, 0x46, 0x46]) && starts(bytes, [0x57, 0x45, 0x42, 0x50], 8))
    return "image/webp";
  return null;
}

/**
 * Reads an uploaded picture (D33, D35): at most 1 MiB, PNG, JPEG or WebP by
 * its bytes. Throws `payload_too_large` or `invalid_argument`.
 */
export async function readPicture(c: Context): Promise<Uint8Array> {
  const length = Number(c.req.header("Content-Length") ?? "0");
  if (length > MAX_AVATAR_BYTES) {
    throw new AwikiError("payload_too_large", "The picture is larger than 1 MiB.", {
      hint: "Use a smaller image; 256×256 is plenty.",
      details: { limit: MAX_AVATAR_BYTES, size: length },
    });
  }
  const bytes = new Uint8Array(await c.req.arrayBuffer());
  if (bytes.length > MAX_AVATAR_BYTES) {
    throw new AwikiError("payload_too_large", "The picture is larger than 1 MiB.", {
      details: { limit: MAX_AVATAR_BYTES, size: bytes.length },
    });
  }
  if (!sniffImage(bytes)) {
    throw new AwikiError("invalid_argument", "The picture must be a PNG, JPEG or WebP image.", {
      hint: "SVG and other formats are not accepted.",
      details: { field: "body", reason: "image_type" },
    });
  }
  return bytes;
}

/** Serves a stored picture so it can never run as a document; null when it isn't one. */
export function servePicture(c: Context, bytes: Uint8Array | null | undefined): Response | null {
  const type = bytes && sniffImage(bytes);
  if (!bytes || !type) return null;
  c.header("Content-Type", type);
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Content-Security-Policy", "default-src 'none'; sandbox");
  c.header("Cache-Control", "private, max-age=86400");
  return c.body(bytes as Uint8Array<ArrayBuffer>);
}
