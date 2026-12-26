import { expect, it } from "vitest";
import { sniffMime } from "../../src/http/sniff.js";

const b = (...parts: (string | number[])[]) =>
  new Uint8Array(
    parts.flatMap((p) => (typeof p === "string" ? [...new TextEncoder().encode(p)] : p)),
  );

it.each([
  ["image/gif", b("GIF89a", [1, 0])],
  ["image/webp", b("RIFF", [0, 0, 0, 0], "WEBPVP8 ")],
  ["audio/wav", b("RIFF", [0, 0, 0, 0], "WAVEfmt ")],
  ["video/mp4", b([0, 0, 0, 24], "ftypisom")],
  ["image/avif", b([0, 0, 0, 24], "ftypavif")],
  ["application/pdf", b("%PDF-1.7\n")],
  ["image/svg+xml", b('<!-- made by hand -->\n<svg viewBox="0 0 1 1"/>')],
  ["text/plain", b("name,value\n请求,1\n")],
  ["text/plain", b("{not json")],
  ["text/plain", b("<html><svg></svg></html>")],
  ["application/octet-stream", b([0, 1, 2, 3])],
  ["application/octet-stream", b([0xc3, 0x28, 0x41])],
])("%s", (mime, bytes) => {
  expect(sniffMime(bytes)).toBe(mime);
});
