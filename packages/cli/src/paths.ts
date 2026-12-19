import { join } from "node:path";

export type Env = Record<string, string | undefined>;

/** Where the CLI keeps config and per-machine state (design §10.3). */
export interface Paths {
  /** `config.json` and `credentials.json`. */
  configDir: string;
  /** `bindings.json`, `base/<sha256>` and the machine salt. */
  stateDir: string;
}

export function resolvePaths(
  env: Env,
  home: string,
  platform: NodeJS.Platform = process.platform,
): Paths {
  if (platform === "win32") {
    const roaming = env.APPDATA ?? join(home, "AppData", "Roaming");
    const local = env.LOCALAPPDATA ?? join(home, "AppData", "Local");
    return { configDir: join(roaming, "awiki"), stateDir: join(local, "awiki", "state") };
  }
  const config = nonEmpty(env.XDG_CONFIG_HOME) ?? join(home, ".config");
  const state = nonEmpty(env.XDG_STATE_HOME) ?? join(home, ".local", "state");
  return { configDir: join(config, "awiki"), stateDir: join(state, "awiki") };
}

function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value === "" ? undefined : value;
}
