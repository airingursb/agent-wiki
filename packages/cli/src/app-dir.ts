/** A built web app on disk, as `awiki publish <dir> --app` sends it (§14.4, D45). */
import { createHash } from "node:crypto";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import {
  APP_FILE_MAX_BYTES,
  APP_MAX_BYTES,
  APP_MAX_FILES,
  type AppManifestInput,
  AwikiError,
  parseAppManifest,
  usesRootUrls,
} from "@awiki/core";
import type { ApiClient } from "./client.js";

export interface AppDir {
  manifest: AppManifestInput;
  /** Bytes of all files. */
  size: number;
  /** Changes when any file, the entry or `spa` does. */
  sha256: string;
  /** The real path of one file with each hash. */
  paths: Map<string, string>;
  /** The entry names its files from the root of the site. */
  rootUrls: boolean;
}

function invalid(message: string, reason: string, hint: string): AwikiError {
  return new AwikiError("invalid_argument", message, {
    hint,
    details: { field: "directory", reason },
  });
}

const tooLarge = (message: string, limit: number, size: number) =>
  new AwikiError("payload_too_large", message, {
    hint: "Leave out what the app doesn't load, or link to large files hosted elsewhere.",
    details: { limit, size },
  });

const mib = (bytes: number) => `${(bytes / 1024 ** 2).toFixed(1)} MiB`;

/** Every file under `root` except hidden ones: path with `/` → real path and size. */
async function walk(root: string): Promise<Map<string, { real: string; size: number }>> {
  const out = new Map<string, { real: string; size: number }>();
  const visit = async (dir: string): Promise<void> => {
    for (const e of (await readdir(dir, { withFileTypes: true })).sort((a, b) =>
      a.name < b.name ? -1 : 1,
    )) {
      if (e.name.startsWith(".")) continue;
      const path = join(dir, e.name);
      const shown = relative(root, path).split(sep).join("/");
      if (e.name === "node_modules") {
        throw invalid(
          "This looks like a source directory: it has node_modules.",
          "source_directory",
          "Build the app and publish the output, like `awiki publish dist --app`.",
        );
      }
      if (e.isDirectory()) {
        await visit(path);
        continue;
      }
      const real = e.isSymbolicLink() ? await realpath(path).catch(() => "") : path;
      const s = real ? await stat(real) : null;
      // A link must not carry something from outside into the page.
      if (!s?.isFile() || !real.startsWith(root + sep)) {
        throw invalid(
          `${shown} is a link to ${s ? "something outside the app" : "nothing"}.`,
          "link",
          "Copy the file into the directory, or remove the link.",
        );
      }
      if (s.size > APP_FILE_MAX_BYTES) {
        throw tooLarge(
          `${shown} is ${mib(s.size)}; the limit is ${mib(APP_FILE_MAX_BYTES)} per file.`,
          APP_FILE_MAX_BYTES,
          s.size,
        );
      }
      out.set(shown, { real, size: s.size });
      if (out.size > APP_MAX_FILES) {
        throw tooLarge(
          `The directory has more than ${APP_MAX_FILES} files.`,
          APP_MAX_FILES,
          out.size,
        );
      }
    }
  };
  await visit(root);
  return out;
}

/** Reads the directory at the real path `root`. */
export async function readAppDir(
  root: string,
  o: { entry: string; spa: boolean },
): Promise<AppDir> {
  const found = await walk(root);
  const size = [...found.values()].reduce((n, f) => n + f.size, 0);
  if (size > APP_MAX_BYTES) {
    throw tooLarge(
      `The app is ${mib(size)}; the limit is ${mib(APP_MAX_BYTES)}.`,
      APP_MAX_BYTES,
      size,
    );
  }
  if (!found.has(o.entry)) {
    throw invalid(
      `There is no ${o.entry} in the directory.`,
      "entry",
      "Pass the page the app starts with, like --entry app.html.",
    );
  }
  const files: AppManifestInput["files"] = {};
  const paths = new Map<string, string>();
  let html = "";
  for (const [path, f] of found) {
    const bytes = await readFile(f.real);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    files[path] = { sha256 };
    paths.set(sha256, f.real);
    if (path === o.entry) html = bytes.toString("utf8");
  }
  const manifest = parseAppManifest({ entry: o.entry, spa: o.spa, files });
  return {
    manifest,
    size,
    sha256: createHash("sha256").update(JSON.stringify(manifest)).digest("hex"),
    paths,
    rootUrls: usesRootUrls(html, manifest.files),
  };
}

const UPLOADS_AT_ONCE = 6;
/** A 50 MiB file on a slow line. */
const UPLOAD_TIMEOUT_MS = 10 * 60_000;

/** Sends the files the server doesn't have yet; returns how many that were. */
export async function uploadAppFiles(
  client: ApiClient,
  page: string | null,
  app: AppDir,
): Promise<number> {
  const { missing } = (
    await client.request<{ missing: string[] }>("POST", "/blobs:check", {
      body: { sha256: [...app.paths.keys()], ...(page ? { page } : {}) },
    })
  ).body;
  const queue = missing.filter((sha) => app.paths.has(sha));
  const total = queue.length;
  await Promise.all(
    Array.from({ length: UPLOADS_AT_ONCE }, async () => {
      for (let sha = queue.pop(); sha; sha = queue.pop()) {
        const data = new Uint8Array(await readFile(app.paths.get(sha) as string));
        await client.request("PUT", `/blobs/${sha}`, {
          raw: { data, type: "application/octet-stream" },
          timeoutMs: UPLOAD_TIMEOUT_MS,
        });
      }
    }),
  );
  return total;
}
