/**
 * `awiki server backup <out.sqlite>` and `awiki server verify` (§18.3, #151).
 * They read the same settings as `awiki server` and run against its database
 * and blob store directly, not through the HTTP API.
 */
import { resolve } from "node:path";
import { AwikiError, isAwikiError } from "@awiki/core";
import { type ParsedArgs, stringFlag } from "../args.js";
import type { Ctx, Output } from "../context.js";
import { emit, FailedWithReport } from "../context.js";
import { loadServer, loadSettings } from "./server-config.js";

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
  const dbProblems = (report.quick_check ?? []).filter((line) => line !== "ok");
  const lines = [
    ...dbProblems.map((line) => `quick_check ${line}`),
    // e.g. "missing rendition 3f2a…  pg_x v2 (v_y) markdown"
    ...report.problems.map((p) => {
      const uses = [
        ...p.versions.map((v) => `${v.page_id} v${v.number} (${v.id}) body`),
        ...p.app_versions.map((v) => `${v.page_id} v${v.number} (${v.id}) app file`),
        ...p.renditions.map((r) => `${r.page_id} v${r.number} (${r.version_id}) ${r.part}`),
        ...p.assets.map((a) => `${a.id}${a.page_id ? ` on ${a.page_id}` : ""} asset`),
        ...p.exports.map((e) => `${e.page_id} v${e.number} (${e.version_id}) ${e.kind}`),
      ].join(", ");
      const kinds = (p.kinds.join("+") || "unused").padEnd(14);
      return `${p.problem.padEnd(7)} ${kinds} ${p.sha256}  ${uses}`;
    }),
  ];
  const missing = report.problems.filter((p) => p.problem === "missing").length;
  const corrupt = report.problems.length - missing;
  const byKind = (["body", "app_file", "rendition", "asset", "export"] as const)
    .map((k) => [k, report.problems.filter((p) => p.kinds.includes(k)).length] as const)
    .filter(([, n]) => n > 0)
    .map(([k, n]) => `${n} ${k.replace("_", " ")}`)
    .join(", ");
  const counts = `${report.versions} versions, ${report.renditions} renditions, ${report.assets} assets`;
  const summary = report.ok
    ? `ok: ${counts}, ${report.blobs} blobs all present, ${report.rehashed} re-hashed (${where}).`
    : `FAILED: ${report.problems.length} of ${report.blobs} blobs missing or corrupt${byKind ? ` (${byKind})` : ""}${dbProblems.length ? ", database failed quick_check" : ""} (${counts}, ${report.rehashed} re-hashed; ${where}).`;
  const out = emit(ctx, report, [...lines, summary].join("\n"));
  if (report.ok) return out;
  // The report stays on stdout; stderr gets the standard error object
  // (AGENTS.md hard rule 2): verify_failed, exit 9 (docs/errors.md).
  const found = [
    `${missing} missing and ${corrupt} corrupt blob${corrupt === 1 ? "" : "s"}`,
    ...(dbProblems.length ? [`${dbProblems.length} quick_check problem(s) in the database`] : []),
  ].join(", and ");
  throw new FailedWithReport(
    new AwikiError("verify_failed", `verify found ${found}.`, {
      hint: ctx.json
        ? "The report on stdout lists every problem, its kinds (body, app_file, rendition, asset, export) and what uses each blob: versions, renditions, PDFs and covers (page id, number, version id) and assets (asset id, page id)."
        : "The lines above list every problem, its kinds (body, app_file, rendition, asset, export) and what uses each blob (versions, renditions, assets, PDFs and covers); run again with --json for the full machine-readable report.",
      details: {
        missing_blobs: missing,
        corrupt_blobs: corrupt,
        // null on Postgres, which has no quick_check.
        quick_check_problems: report.quick_check === null ? null : dbProblems.length,
      },
    }),
    out.stdout,
  );
}
