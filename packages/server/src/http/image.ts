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
