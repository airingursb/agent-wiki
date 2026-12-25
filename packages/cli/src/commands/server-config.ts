/**
 * Shared by `awiki server` and its `backup` / `verify` subcommands: the lazy
 * server import and the settings they all read (flags > AWIKI_* > --config
 * file > defaults, §18.2).
 */
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { AwikiError } from "@awiki/core";
import { type ParsedArgs, stringFlag } from "../args.js";
import type { Ctx } from "../context.js";

export type StartModule = typeof import("@awiki/server/start");
export type Loaded = ReturnType<StartModule["loadStartConfig"]>;

export async function loadServer(): Promise<StartModule> {
  try {
    return await import("@awiki/server/start");
  } catch (err) {
    throw new AwikiError("unavailable", "The awiki server isn't installed with this CLI.", {
      hint: "Install the full `awiki` package (it includes the server), or run the Docker image.",
      details: { reason: "server_missing", cause: String((err as Error).message ?? err) },
    });
  }
}

export async function loadSettings(ctx: Ctx, args: ParsedArgs, s: StartModule): Promise<Loaded> {
  const { io } = ctx;
  const configPath = stringFlag(args, "config") ?? io.env.AWIKI_CONFIG;
  let file: string | undefined;
  if (configPath) {
    try {
      file = await readFile(resolve(io.cwd, configPath), "utf8");
    } catch (err) {
      throw new AwikiError("invalid_argument", `Can't read config file ${configPath}.`, {
        details: { field: "config", reason: (err as NodeJS.ErrnoException).code ?? "unreadable" },
      });
    }
  }
  const flags: Record<string, string> = {};
  const set = (key: string, flag: string) => {
    const v = stringFlag(args, flag);
    if (v !== undefined) flags[key] = v;
  };
  set("data", "data");
  set("port", "port");
  set("contentPort", "content-port");
  set("host", "host");
  set("publicUrl", "public-url");
  set("contentUrl", "content-url");
  set("databaseUrl", "database-url");
  set("bootstrapAdmin", "bootstrap-admin");
  set("blobs", "blobs");

  try {
    return s.loadStartConfig({
      flags,
      env: io.env,
      ...(file !== undefined ? { file } : {}),
      cwd: io.cwd,
    });
  } catch (err) {
    // loadStartConfig does no I/O, so whatever it throws (ConfigError, or the
    // TOML parser's errors for a malformed file) is a configuration problem.
    const fromFile = !(err instanceof s.ConfigError) && file !== undefined;
    throw new AwikiError(
      "invalid_argument",
      fromFile
        ? `${configPath} is not valid TOML: ${(err as Error).message}`
        : (err as Error).message,
      {
        hint: "Check the flags, AWIKI_* variables and config file (precedence in that order).",
        details: { field: fromFile ? "config" : "settings", reason: "invalid" },
      },
    );
  }
}
