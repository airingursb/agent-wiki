/**
 * Web app pages (§14.4, D45): the manifest that is an app version's body, and
 * what serving its files needs to know. Shared by the CLI, which writes
 * manifests, and the server, which checks and serves them.
 */
import { AwikiError } from "./errors.js";

/** D18. */
export const APP_MAX_FILES = 5000;
export const APP_MAX_BYTES = 200 * 1024 * 1024;
export const APP_FILE_MAX_BYTES = 50 * 1024 * 1024;
const MAX_PATH = 512;

export interface AppFile {
  sha256: string;
  size: number;
  mime: string;
}

export interface AppManifest {
  entry: string;
  spa: boolean;
  files: Record<string, AppFile>;
}

/** What a client sends: the server fills in sizes and types. */
export interface AppManifestInput {
  entry: string;
  spa: boolean;
  files: Record<string, { sha256: string }>;
}

function bad(message: string, reason: string, hint?: string): AwikiError {
  return new AwikiError("invalid_argument", message, {
    ...(hint ? { hint } : {}),
    details: { field: "manifest", reason },
  });
}

/** A relative path with `/` between names that can't leave the app's directory. */
export function isAppPath(path: string): boolean {
  return (
    path.length > 0 &&
    path.length <= MAX_PATH &&
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it rejects
    !/[\\\u0000-\u001f\u007f]/.test(path) &&
    path.split("/").every((name) => name !== "" && name !== "." && name !== "..")
  );
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Checks a manifest as a client sends it. Throws `invalid_argument` or `payload_too_large`. */
export function parseAppManifest(value: unknown): AppManifestInput {
  if (!isRecord(value) || !isRecord(value.files))
    throw bad("`manifest` must have an entry and files.", "invalid");
  const { entry, files } = value;
  const spa = value.spa ?? false;
  if (typeof spa !== "boolean") throw bad("`manifest.spa` must be true or false.", "invalid");
  const paths = Object.keys(files);
  if (paths.length === 0) throw bad("The app has no files.", "empty");
  if (paths.length > APP_MAX_FILES) {
    throw new AwikiError(
      "payload_too_large",
      `The app has ${paths.length} files; the limit is ${APP_MAX_FILES}.`,
      {
        hint: "Publish the built output, not the source directory.",
        details: { limit: APP_MAX_FILES, size: paths.length },
      },
    );
  }
  const out: AppManifestInput["files"] = Object.create(null);
  for (const path of paths.sort()) {
    const file = files[path];
    if (!isAppPath(path)) throw bad(`"${path.slice(0, 200)}" is not a usable path.`, "path");
    if (!isRecord(file) || typeof file.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(file.sha256))
      throw bad(`"${path}" needs the sha256 of the file.`, "invalid");
    out[path] = { sha256: file.sha256 };
  }
  if (typeof entry !== "string" || !out[entry])
    throw bad("`manifest.entry` must be one of the files.", "entry");
  if (appFileMime(entry) !== "text/html") throw bad("The entry must be an HTML file.", "entry");
  return { entry, spa, files: out };
}

/** The one way a manifest is written, so the same app always has the same hash. One line per file, for diffs. */
export function appManifestText(m: AppManifest): string {
  const files = Object.keys(m.files)
    .sort()
    .map((path) => {
      const { sha256, size, mime } = m.files[path] as AppFile;
      return `    ${JSON.stringify(path)}: ${JSON.stringify({ sha256, size, mime })}`;
    });
  return `{\n  "entry": ${JSON.stringify(m.entry)},\n  "spa": ${m.spa},\n  "files": {\n${files.join(",\n")}\n  }\n}\n`;
}

/** Reads a stored manifest back. Its files have no prototype, so `files[path]` only finds files. */
export function readAppManifest(text: string): AppManifest {
  const m = JSON.parse(text) as AppManifest;
  return { ...m, files: Object.assign(Object.create(null), m.files) };
}

const MIME: Record<string, string> = {
  html: "text/html",
  htm: "text/html",
  js: "text/javascript",
  mjs: "text/javascript",
  css: "text/css",
  json: "application/json",
  map: "application/json",
  webmanifest: "application/manifest+json",
  wasm: "application/wasm",
  txt: "text/plain",
  md: "text/markdown",
  csv: "text/csv",
  xml: "application/xml",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  ico: "image/x-icon",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  ogg: "audio/ogg",
  wav: "audio/wav",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  pdf: "application/pdf",
  zip: "application/zip",
};

/** A file's type, from its name (D45). */
export function appFileMime(path: string): string {
  const ext = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase() ?? "";
  return Object.hasOwn(MIME, ext) ? (MIME[ext] as string) : "application/octet-stream";
}

/** From the directory of `from` to `to`, both paths inside the app. */
function relativePath(from: string, to: string): string {
  const dir = from.split("/").slice(0, -1);
  const target = to.split("/");
  while (dir.length > 0 && target.length > 1 && dir[0] === target[0]) {
    dir.shift();
    target.shift();
  }
  const path = "../".repeat(dir.length) + target.join("/");
  // `a:b.js` alone would read as a scheme.
  return /^[^/]*:/.test(path) ? `./${path}` : path;
}

const ROOTED: Record<"html" | "css", RegExp> = {
  // `src="/x"`, `href='/x'`, `poster=/x`, and `url(/x)` in style attributes and elements.
  html: /(\b(?:src|href|poster|data)\s*=\s*["']?|\burl\(\s*["']?)\/(?!\/)([^"'\s<>)]+)/gi,
  css: /(\burl\(\s*["']?|@import\s+["'])\/(?!\/)([^"'\s)]+)/gi,
};

function eachRooted(
  text: string,
  type: "html" | "css",
  files: Record<string, unknown>,
  replace: (lead: string, path: string, rest: string) => string,
): string {
  return text.replace(ROOTED[type], (whole, lead: string, address: string) => {
    const end = address.search(/[?#]/);
    const raw = end < 0 ? address : address.slice(0, end);
    let path = raw;
    try {
      path = decodeURIComponent(raw);
    } catch {}
    if (!Object.hasOwn(files, path)) return whole;
    return replace(lead, path, end < 0 ? "" : address.slice(end));
  });
}

const encodePath = (path: string) =>
  path
    .split("/")
    .map((name) => encodeURIComponent(name).replace(/%3A/g, ":"))
    .join("/");

/**
 * Makes addresses from the root (`/assets/app.js`) relative where they name a
 * file of the app, so a build made for the root of a site also runs under the
 * pass path. HTML and CSS only: what a script does with a string can't be known.
 */
export function relativeAppUrls(
  text: string,
  type: "html" | "css",
  from: string,
  files: Record<string, unknown>,
): string {
  return eachRooted(
    text,
    type,
    files,
    (lead, path, rest) => lead + encodePath(relativePath(from, path)) + rest,
  );
}

/** Whether an entry file names files of the app from the root: its scripts then may too. */
export function usesRootUrls(html: string, files: Record<string, unknown>): boolean {
  let found = false;
  eachRooted(html, "html", files, (lead, path, rest) => {
    found = true;
    return `${lead}/${path}${rest}`;
  });
  return found;
}
