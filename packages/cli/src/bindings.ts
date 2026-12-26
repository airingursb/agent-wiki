import { realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Paths } from "./paths.js";
import { readJson, writeAtomic, writeJson } from "./store.js";

/**
 * A binding maps a local file to the page and version it was last published
 * as or pulled from (§10.5). Keyed by real path, kept outside the file and the
 * repo, so it is per machine and the file stays clean.
 */
export interface Binding {
  server: string;
  page: string;
  version: { id: string; number: number };
  /** The version's body. */
  sha256: string;
  /** The file's own hash, when it holds images inline that the version has as assets (D44). */
  source_sha256?: string;
  /** Those images: asset id → sha256 of the `data:` URI in the file. */
  inline_assets?: Record<string, string>;
  /** Set for a web app's directory: what it was last published with (D45). */
  app?: { entry: string; spa: boolean };
  updated_at: number;
}

type BindingsFile = Record<string, Binding>;

export function bindingsPath(paths: Paths): string {
  return join(paths.stateDir, "bindings.json");
}

/** The key a file is bound under: its real path, or its absolute path if it does not exist yet. */
export async function bindingKey(file: string, cwd: string): Promise<string> {
  const absolute = resolve(cwd, file);
  try {
    return await realpath(absolute);
  } catch {
    return absolute;
  }
}

export async function getBinding(paths: Paths, key: string): Promise<Binding | null> {
  const file = await readJson<BindingsFile>(bindingsPath(paths), {});
  return file[key] ?? null;
}

export async function saveBinding(paths: Paths, key: string, binding: Binding): Promise<void> {
  const file = await readJson<BindingsFile>(bindingsPath(paths), {});
  file[key] = binding;
  await writeJson(bindingsPath(paths), file);
}

/**
 * Keeps the body of a version we have seen, so `pull` can do a 3-way merge
 * later. Private pages may be among them, hence mode 0600.
 */
export async function saveBaseCopy(paths: Paths, sha256: string, body: string): Promise<void> {
  await writeAtomic(join(paths.stateDir, "base", sha256), body, 0o600);
}

export function baseCopyPath(paths: Paths, sha256: string): string {
  return join(paths.stateDir, "base", sha256);
}
