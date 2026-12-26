/**
 * What an uploaded file is, from its bytes (§14.1). The client's own
 * `Content-Type` is never trusted: a wrong type here would let a file run as
 * something it isn't when it is served.
 */
const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));
const at = (b: Uint8Array, sig: number[], from = 0) =>
  b.length >= from + sig.length && sig.every((x, i) => b[from + i] === x);

const SIGNATURES: [mime: string, sig: number[], from?: number][] = [
  ["image/png", [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
  ["image/jpeg", [0xff, 0xd8, 0xff]],
  ["image/gif", ascii("GIF87a")],
  ["image/gif", ascii("GIF89a")],
  ["video/webm", [0x1a, 0x45, 0xdf, 0xa3]],
  ["audio/mpeg", ascii("ID3")],
  ["audio/mpeg", [0xff, 0xfb]],
  ["audio/ogg", ascii("OggS")],
  ["audio/flac", ascii("fLaC")],
  ["application/pdf", ascii("%PDF-")],
  ["application/zip", [0x50, 0x4b, 0x03, 0x04]],
  ["application/gzip", [0x1f, 0x8b]],
  ["font/woff", ascii("wOFF")],
  ["font/woff2", ascii("wOF2")],
];

/** Brands of ISO media files (`ftyp` box). */
const BRANDS: [RegExp, string][] = [
  [/^(?:avif|avis)/, "image/avif"],
  [/^(?:heic|heix|mif1|msf1)/, "image/heic"],
  [/^M4A/, "audio/mp4"],
  [/^qt/, "video/quicktime"],
  [/./, "video/mp4"],
];

export function sniffMime(bytes: Uint8Array): string {
  for (const [mime, sig, from] of SIGNATURES) if (at(bytes, sig, from)) return mime;
  if (at(bytes, ascii("RIFF"))) {
    if (at(bytes, ascii("WEBP"), 8)) return "image/webp";
    if (at(bytes, ascii("WAVE"), 8)) return "audio/wav";
  }
  if (at(bytes, ascii("ftyp"), 4)) {
    const brand = String.fromCharCode(...bytes.slice(8, 12));
    return BRANDS.find(([re]) => re.test(brand))?.[1] ?? "video/mp4";
  }
  return sniffText(bytes) ?? "application/octet-stream";
}

/** SVG, JSON or plain text; HTML counts as plain text, so it is never served as a page. */
function sniffText(bytes: Uint8Array): string | null {
  // NUL and other control bytes don't occur in text files.
  if (bytes.subarray(0, 8192).some((b) => b < 9 || (b > 13 && b < 32 && b !== 27))) return null;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  const head = text.trimStart().slice(0, 4096);
  if (/^(?:<\?xml[^>]*>\s*)?(?:<!--[^>]*-->\s*)*(?:<!DOCTYPE svg[^>]*>\s*)?<svg[\s>]/i.test(head)) {
    return "image/svg+xml";
  }
  if (/^[[{]/.test(head)) {
    try {
      JSON.parse(text);
      return "application/json";
    } catch {}
  }
  return "text/plain";
}

/** Raster images: safe to show inline from the app origin. */
export const isRaster = (mime: string): boolean => /^image\/(?:png|jpeg|gif|webp|avif)$/.test(mime);
