import { join } from "node:path";
import { AwikiError } from "@awiki/core";
import type { Env, Paths } from "./paths.js";
import { readJson, writeJson } from "./store.js";

export interface Config {
  default_server?: string;
  servers: Record<string, Record<string, never>>;
}

const EMPTY: Config = { servers: {} };

export function configPath(paths: Paths): string {
  return join(paths.configDir, "config.json");
}

export async function loadConfig(paths: Paths): Promise<Config> {
  const config = await readJson<Config>(configPath(paths), EMPTY);
  return { ...config, servers: config.servers ?? {} };
}

export async function saveConfig(paths: Paths, config: Config): Promise<void> {
  await writeJson(configPath(paths), config);
}

/** Normalises a server URL to its origin (`https://wiki.example.com`). */
export function normalizeServer(raw: string): string {
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    throw new AwikiError("invalid_argument", `"${raw}" is not a server URL.`, {
      hint: "Give the server's address, e.g. https://wiki.example.com or http://localhost:7420.",
    });
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new AwikiError("invalid_argument", `"${raw}" is not an http(s) URL.`);
  }
  if (url.username || url.password) {
    throw new AwikiError("invalid_argument", "Server URLs must not contain credentials.", {
      hint: "Sign in with `awiki login <url>` or `--token` instead.",
    });
  }
  return url.origin;
}

/**
 * Which server a command talks to (§10.3): a URL selector's origin, then
 * `--server`, then `AWIKI_URL`, then the default server in config.
 */
export function resolveServer(
  options: { selectorOrigin?: string | null; flag?: string | undefined; env: Env },
  config: Config,
): string {
  const raw =
    options.selectorOrigin ?? options.flag ?? options.env.AWIKI_URL ?? config.default_server;
  if (!raw) {
    throw new AwikiError("unauthenticated", "No server configured.", {
      hint: "Sign in to a server first, or pass --server / set AWIKI_URL.",
      next: ["awiki login <url>"],
    });
  }
  return normalizeServer(raw);
}
