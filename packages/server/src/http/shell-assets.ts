/** The built reader shell on disk: which files an entry needs, and serving them. */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AppPageAssets } from "./app-page.js";

const DEFAULT_SHELL_DIR = fileURLToPath(new URL("../../../reader/dist/shell", import.meta.url));
export const SHELL_ENTRY = "src/shell/main.tsx";
const ASSET = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.(js|css|map)$/;

type Manifest = Record<string, { file?: string; css?: string[]; imports?: string[] }>;

/**
 * The stylesheets an entry needs: its own and those of every chunk it imports.
 * Vite moves CSS shared by two entries (home.css) into the shared chunk.
 */
export function cssOf(
  m: Record<string, { css?: string[]; imports?: string[] }>,
  entry: string,
): string[] {
  const css: string[] = [];
  const seen = new Set<string>();
  const walk = (key: string) => {
    if (seen.has(key)) return;
    seen.add(key);
    const chunk = m[key];
    for (const i of chunk?.imports ?? []) walk(i);
    for (const c of chunk?.css ?? []) if (!css.includes(c)) css.push(c);
  };
  walk(entry);
  return css;
}

export class ShellAssets {
  private readonly dir: string;
  private manifest: Promise<Manifest | null> | undefined;

  constructor(dir?: string) {
    this.dir = dir ?? DEFAULT_SHELL_DIR;
  }

  /** The built files of one Vite entry (`src/shell/main.tsx`, `src/home/main.tsx`), or null. */
  async entry(entry: string = SHELL_ENTRY): Promise<AppPageAssets | null> {
    this.manifest ??= readFile(join(this.dir, ".vite", "manifest.json"), "utf8")
      .then((text) => JSON.parse(text) as Manifest)
      .catch(() => null);
    const m = await this.manifest;
    // Don't remember a missing build: after `pnpm build` the next request finds it.
    if (!m) this.manifest = undefined;
    const found = m?.[entry];
    return m && found?.file ? { js: found.file, css: cssOf(m, entry) } : null;
  }

  /** `GET /_shell/assets/:file`. */
  async serve(file: string): Promise<Response> {
    const missing = () => new Response("Not found", { status: 404 });
    if (!ASSET.test(file)) return missing();
    const bytes = await readFile(join(this.dir, "assets", file)).catch(() => null);
    if (!bytes) return missing();
    const type = file.endsWith(".css")
      ? "text/css"
      : file.endsWith(".js")
        ? "text/javascript"
        : "application/json";
    return new Response(bytes, {
      headers: {
        "Content-Type": `${type}; charset=utf-8`,
        "Cache-Control": "public, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }
}
