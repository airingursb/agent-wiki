/**
 * `awiki server` (§18.1–18.2, #30): runs the server in this process until
 * SIGINT/SIGTERM. `awiki server backup` and `awiki server verify` (§18.3,
 * #151) live in server-ops.ts. The server package is imported lazily, so the
 * rest of the CLI never loads it (AGENTS.md dependency rule: only `cli` may
 * import `server`, and only for this command).
 */
import { rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { AwikiError } from "@awiki/core";
import type { ParsedArgs } from "../args.js";
import type { Ctx, Output } from "../context.js";
import { loadServer, loadSettings } from "./server-config.js";
import { serverBackup, serverVerify } from "./server-ops.js";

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
  sample: "string",
} as const;

export async function server(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const sub = args.positionals[0];
  if (sub === "backup") return serverBackup(ctx, args);
  if (sub === "verify") return serverVerify(ctx, args);
  const { io } = ctx;
  if (!io.print || !io.waitForShutdown) {
    throw new AwikiError("internal", "awiki server needs a process to run in.");
  }
  if (sub !== undefined) {
    throw new AwikiError("invalid_argument", `Unexpected argument: ${sub}`, {
      hint: "Run `awiki server --help` to see its options and subcommands (backup, verify).",
    });
  }
  if (args.flags.has("sample")) {
    throw new AwikiError("invalid_argument", "--sample only applies to `awiki server verify`.", {
      details: { field: "sample", reason: "unexpected" },
    });
  }
  const s = await loadServer();
  const { config, warnings } = await loadSettings(ctx, args, s);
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
