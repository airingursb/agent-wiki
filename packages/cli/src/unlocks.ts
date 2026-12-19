import { join } from "node:path";
import type { ApiClient } from "./client.js";
import type { Paths } from "./paths.js";
import { readJson, writeJson } from "./store.js";

/**
 * Unlock tokens for password pages (§12.2: an unlock lasts 24 h per browser
 * or CLI). `awiki get <page> --password <pw>` trades the password for a
 * signed token, which is kept here (mode 0600, never the password) and sent
 * as `X-Awiki-Unlock` on later requests for that page.
 */
interface Unlock {
  token: string;
  expires_at: number;
}

type UnlocksFile = Record<string, Unlock>;

const path = (paths: Paths) => join(paths.stateDir, "unlocks.json");
const keyOf = (server: string, page: string) => `${server} ${page}`;

export async function storedUnlock(
  paths: Paths,
  server: string,
  page: string,
  now: number,
): Promise<string | null> {
  const file = await readJson<UnlocksFile>(path(paths), {});
  const u = file[keyOf(server, page)];
  return u && u.expires_at > now ? u.token : null;
}

/** Checks the password with the server and keeps the unlock token; wrong passwords throw `forbidden`. */
export async function unlock(
  paths: Paths,
  client: ApiClient,
  page: string,
  password: string,
  now: number,
): Promise<string> {
  const res = await client.request<{ unlock_token: string; expires_at: number }>(
    "POST",
    `/pages/${page}/unlock`,
    {
      body: { password },
    },
  );
  const file = await readJson<UnlocksFile>(path(paths), {});
  for (const [k, u] of Object.entries(file)) if (u.expires_at <= now) delete file[k];
  file[keyOf(client.server, page)] = {
    token: res.body.unlock_token,
    expires_at: res.body.expires_at,
  };
  await writeJson(path(paths), file, 0o600);
  return res.body.unlock_token;
}
