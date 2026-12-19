import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { AwikiError } from "@awiki/core";

/** Reads a JSON file, or returns `fallback` when it does not exist. */
export async function readJson<T>(path: string, fallback: T): Promise<T> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw err;
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new AwikiError("internal", `${path} is not valid JSON.`, {
      hint: "Fix or delete the file, then run the command again.",
    });
  }
}

/**
 * Writes `value` as JSON through a temp file and a rename, so a crash or a
 * concurrent `awiki` never leaves a half-written file behind.
 */
export async function writeJson(path: string, value: unknown, mode = 0o644): Promise<void> {
  await writeAtomic(path, `${JSON.stringify(value, null, 2)}\n`, mode);
}

export async function writeAtomic(
  path: string,
  data: string | Uint8Array,
  mode = 0o644,
): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  await writeFile(tmp, data, { mode });
  await chmod(tmp, mode);
  await rename(tmp, path);
}
