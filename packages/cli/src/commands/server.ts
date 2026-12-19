/**
 * `awiki server` (§18.1–18.2, #30): runs the server in this process until
 * SIGINT/SIGTERM. The server package is imported lazily, so the rest of the
 * CLI never loads it (AGENTS.md dependency rule: only `cli` may import
 * `server`, and only for this command).
 */
import { readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { AwikiError } from "@awiki/core";
import { type ParsedArgs, stringFlag } from "../args.js";
import type { Ctx, Output } from "../context.js";

export const SERVER_FLAGS = {
  data: "string",
  config: "string",
  port: "string",
  "content-port": "string",
  host: "string",
  "public-url": "string",
  "content-url": "string",
  "database-url": "string",
  "bootstrap-admin": "string",
  blobs: "string",
} as const;

type StartModule = typeof import("@awiki/server/start");

async function loadServer(): Promise<StartModule> {
  try {
    return await import("@awiki/server/start");
  } catch (err) {
    throw new AwikiError("unavailable", "The awiki server isn't installed with this CLI.", {
      hint: "Install the full `awiki` package (it includes the server), or run the Docker image.",
      details: { reason: "server_missing", cause: String((err as Error).message ?? err) },
    });
  }
}

export async function server(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const { io } = ctx;
  if (!io.print || !io.waitForShutdown) {
    throw new AwikiError("internal", "awiki server needs a process to run in.");
  }
  if (args.positionals.length > 0) {
    throw new AwikiError("invalid_argument", `Unexpected argument: ${args.positionals[0]}`, {
      hint: "Run `awiki server --help` to see its options.",
    });
  }
  const s = await loadServer();
  // Flags > env > --config file (or AWIKI_CONFIG) > defaults (§18.2).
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

  let loaded: ReturnType<StartModule["loadStartConfig"]>;
  try {
    loaded = s.loadStartConfig({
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
  const { config, warnings } = loaded;
  const running = await s.startServer(config, io.env);
  const allWarnings = [...warnings, ...running.warnings];
  // For probes that can't know the effective port (the image's HEALTHCHECK):
  // the app origin's real listening address, removed again on shutdown.
  const addressFile = io.env.AWIKI_ADDRESS_FILE;
  if (addressFile) await writeFile(resolve(io.cwd, addressFile), `${running.appAddress}\n`);
  const bootstrap =
    running.bootstrapPassword && config.bootstrapAdmin
      ? { handle: config.bootstrapAdmin, password: running.bootstrapPassword }
      : null;

  if (ctx.json) {
    io.print(
      `${JSON.stringify({
        state: "listening",
        app_url: config.publicUrl,
        content_url: config.contentUrl,
        app_address: running.appAddress,
        content_address: running.contentAddress,
        data_dir: config.dataDir,
        database: config.databaseUrl ? "postgres" : "sqlite",
        bootstrap_admin: bootstrap,
        warnings: allWarnings,
      })}\n`,
    );
  } else {
    for (const w of allWarnings) io.log(`warning: ${w}`);
    if (bootstrap) {
      io.print(
        `Created admin ${bootstrap.handle}. One-time password (shown once): ${bootstrap.password}\n`,
      );
    }
    io.print(
      `awiki server: ${config.publicUrl} (listening on ${running.appAddress}), content ${config.contentUrl} (listening on ${running.contentAddress})\nData: ${config.dataDir}. Stop with Ctrl-C.\n`,
    );
  }

  const signal = await io.waitForShutdown();
  await running.close();
  if (addressFile) await rm(resolve(io.cwd, addressFile), { force: true });
  if (ctx.json) io.print(`${JSON.stringify({ state: "stopped", signal })}\n`);
  else io.log(`awiki server stopped (${signal}).`);
  return { stdout: "" };
}
