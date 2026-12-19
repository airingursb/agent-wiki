import { join } from "node:path";
import { AwikiError } from "@awiki/core";
import type { Env, Paths } from "./paths.js";
import { readJson, writeJson } from "./store.js";

/** One stored token per server. The OS keychain is a later step; this file is mode 0600. */
export interface StoredCredential {
  token: string;
  token_id: string | null;
  handle: string | null;
  saved_at: number;
}

interface CredentialsFile {
  servers: Record<string, StoredCredential>;
}

export const TOKEN_PATTERN = /^awiki_[A-Za-z0-9_-]{43}$/;

export function credentialsPath(paths: Paths): string {
  return join(paths.configDir, "credentials.json");
}

async function load(paths: Paths): Promise<CredentialsFile> {
  const file = await readJson<CredentialsFile>(credentialsPath(paths), { servers: {} });
  return { servers: file.servers ?? {} };
}

export async function getCredential(
  paths: Paths,
  server: string,
): Promise<StoredCredential | null> {
  return (await load(paths)).servers[server] ?? null;
}

export async function saveCredential(
  paths: Paths,
  server: string,
  credential: StoredCredential,
): Promise<void> {
  const file = await load(paths);
  file.servers[server] = credential;
  await writeJson(credentialsPath(paths), file, 0o600);
}

/** Returns true when something was removed. */
export async function removeCredential(paths: Paths, server: string): Promise<boolean> {
  const file = await load(paths);
  if (!file.servers[server]) return false;
  delete file.servers[server];
  await writeJson(credentialsPath(paths), file, 0o600);
  return true;
}

/** `AWIKI_TOKEN` wins over the stored token (§10.3), so CI and sandboxes need no login. */
export async function tokenFor(paths: Paths, server: string, env: Env): Promise<string | null> {
  if (env.AWIKI_TOKEN) return env.AWIKI_TOKEN;
  return (await getCredential(paths, server))?.token ?? null;
}

export function assertTokenShape(token: string): void {
  if (!TOKEN_PATTERN.test(token)) {
    throw new AwikiError("invalid_argument", "That does not look like an awiki API token.", {
      hint: "Tokens start with `awiki_` followed by 43 characters. Create one with `awiki token create`.",
    });
  }
}

export function notSignedIn(server: string): AwikiError {
  return new AwikiError("unauthenticated", `Not signed in to ${server}.`, {
    hint: "Sign in, or set AWIKI_TOKEN to an API token.",
    next: [`awiki login ${server}`],
  });
}
