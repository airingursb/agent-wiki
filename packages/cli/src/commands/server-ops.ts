/**
 * `awiki server backup <out.sqlite>` and `awiki server verify` (§18.3, #151).
 * They read the same settings as `awiki server` and run against its database
 * and blob store directly, not through the HTTP API.
 */
import { resolve } from "node:path";
import { AwikiError, isAwikiError } from "@awiki/core";
import { type ParsedArgs, stringFlag } from "../args.js";
import type { Ctx, Output } from "../context.js";
import { emit } from "../context.js";
import { loadServer, loadSettings } from "./server-config.js";

/** Exit code when verify finds missing or corrupt blobs (the report is on stdout). */
export const EXIT_VERIFY_FAILED = 1;

function noMoreArgs(args: ParsedArgs, from: number, usage: string): void {
  const extra = args.positionals[from];
  if (extra !== undefined) {
    throw new AwikiError("invalid_argument", `Unexpected argument: ${extra}`, {
      hint: `Usage: ${usage}`,
    });
  }
}

export async function serverBackup(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const usage = "awiki server backup <out.sqlite> [--data <dir>]";
  const target = args.positionals[1];
  if (!target) {
    throw new AwikiError("invalid_argument", "Name the backup file.", {
      hint: `Usage: ${usage}`,
      next: ["awiki server backup ./awiki-backup.sqlite"],
      details: { field: "out", reason: "missing" },
    });
  }
  noMoreArgs(args, 2, usage);
  if (args.flags.has("sample")) {
    throw new AwikiError("invalid_argument", "--sample only applies to `awiki server verify`.", {
      details: { field: "sample", reason: "unexpected" },
    });
  }
  const s = await loadServer();
  const { config, warnings } = await loadSettings(ctx, args, s);
  for (const w of warnings) ctx.io.log(`warning: ${w}`);
  const result = await s.backupSqlite(config, resolve(ctx.io.cwd, target));
  const human = [
    `Backed up ${result.source} to ${result.out} (${result.bytes} bytes).`,
    `Blobs are not in the backup. Copy ${result.blobs.location} after it, with one of:`,
    ...result.blobs.copy.map((c) => `  ${c}`),
    "Blobs never change once written, so the copy is safe while the server runs and can be incremental.",
  ].join("\n");
  return emit(ctx, result, human);
}

function sampleFlag(args: ParsedArgs, fallback: number): number {
  const raw = stringFlag(args, "sample");
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw)) {
    throw new AwikiError("invalid_argument", `--sample must be a whole number, not "${raw}".`, {
      hint: "Pass how many blobs to re-hash, e.g. --sample 500; 0 only checks they exist.",
      details: { field: "sample", reason: "invalid" },
    });
  }
  return Number(raw);
}

export async function serverVerify(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  noMoreArgs(args, 1, "awiki server verify [--data <dir>] [--sample <n>]");
  const s = await loadServer();
  const sample = sampleFlag(args, s.DEFAULT_VERIFY_SAMPLE);
  const { config, warnings } = await loadSettings(ctx, args, s);
  for (const w of warnings) ctx.io.log(`warning: ${w}`);
  let report: Awaited<ReturnType<typeof s.verifyServer>>;
  try {
    report = await s.verifyServer(config, { sample });
  } catch (err) {
    if (isAwikiError(err)) throw err;
    // Not a verdict on the data: the database or blob store couldn't be read.
    throw new AwikiError("unavailable", `Couldn't verify: ${(err as Error).message}`, {
      hint: "Check the database and blob store settings (--data, --database-url, --blobs) and that they are reachable.",
      details: { dependency: config.databaseUrl ? "postgres" : config.s3 ? "s3" : "disk" },
    });
  }
  const where = `${report.database}, ${report.blob_store} blobs`;
  const lines = report.problems.map((p) => {
    const uses = p.versions.map((v) => `${v.page_id} v${v.number} (${v.id})`).join(", ");
    return `${p.problem.padEnd(7)} ${p.sha256}  ${uses}`;
  });
  const summary = report.ok
    ? `ok: ${report.versions} versions, ${report.blobs} blobs all present, ${report.rehashed} re-hashed (${where}).`
    : `FAILED: ${report.problems.length} of ${report.blobs} blobs missing or corrupt (${report.versions} versions, ${report.rehashed} re-hashed; ${where}).`;
  const out = emit(ctx, report, [...lines, summary].join("\n"));
  return report.ok ? out : { ...out, code: EXIT_VERIFY_FAILED };
}
