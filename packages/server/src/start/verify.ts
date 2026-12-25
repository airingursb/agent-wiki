/**
 * `awiki server verify` (§18.3): the restore check. Every `versions.body_sha256`
 * must name a blob in the store (I3, §6.6), and a random sample of those blobs
 * is read back and re-hashed. Works on SQLite and Postgres, disk and S3; it
 * only reads, through the same `Db` and `BlobStore` the server uses. A SQLite
 * file is first run through `PRAGMA quick_check`. Only version bodies are
 * checked: renditions, assets and avatars are not.
 */
import { existsSync } from "node:fs";
import { AwikiError, isAwikiError } from "@awiki/core";
import BetterSqlite3 from "better-sqlite3";
import { DiskBlobStore } from "../blobs/disk.js";
import { S3BlobStore } from "../blobs/s3.js";
import { type BlobStore, sha256Hex } from "../blobs/store.js";
import { type Db, openPostgres, openSqlite } from "../db/connect.js";
import { sqlitePath } from "./backup.js";
import type { StartConfig } from "./config.js";

export const DEFAULT_VERIFY_SAMPLE = 100;

export interface VersionUse {
  id: string;
  page_id: string;
  number: number;
}

export interface BlobProblem {
  sha256: string;
  problem: "missing" | "corrupt";
  /** The versions whose body is this blob. */
  versions: VersionUse[];
}

export interface VerifyReport {
  ok: boolean;
  /** Version rows checked. */
  versions: number;
  /** Distinct body blobs they name. */
  blobs: number;
  /** Blobs read back and re-hashed. */
  rehashed: number;
  problems: BlobProblem[];
}

export interface VerifyOptions {
  /** How many present blobs to re-hash. Default `DEFAULT_VERIFY_SAMPLE`; 0 skips re-hashing. */
  sample?: number;
  /** In [0, 1); tests pass a seeded one. */
  random?: () => number;
  /** Distinct hashes read per query (also per `in (…)` batch, capped at 500). */
  pageSize?: number;
}

const CONCURRENCY = 16;
/** Hashes per `body_sha256 in (…)` query; well under SQLite's bound-parameter limit. */
const USES_BATCH = 500;

async function inBatches<T, R>(items: T[], fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += CONCURRENCY) {
    out.push(...(await Promise.all(items.slice(i, i + CONCURRENCY).map(fn))));
  }
  return out;
}

/**
 * Reads the blob and hashes it again. The stores already refuse bytes that
 * don't match (`verifyBlob`, an `internal` AwikiError); any other error (the
 * disk or bucket can't be read) is not a verdict on the blob and is rethrown.
 */
async function intact(blobs: BlobStore, sha256: string): Promise<"ok" | "missing" | "corrupt"> {
  let bytes: Uint8Array | null;
  try {
    bytes = await blobs.get(sha256);
  } catch (err) {
    if (isAwikiError(err) && err.code === "internal") return "corrupt";
    throw err;
  }
  if (bytes === null) return "missing";
  return sha256Hex(bytes) === sha256 ? "ok" : "corrupt";
}

export async function verifyStore(
  db: Db,
  blobs: BlobStore,
  options: VerifyOptions = {},
): Promise<VerifyReport> {
  const sample = options.sample ?? DEFAULT_VERIFY_SAMPLE;
  const random = options.random ?? Math.random;
  const pageSize = options.pageSize ?? 1000;
  const q = db.kysely;

  const counted = await q
    .selectFrom("versions")
    .select((eb) => eb.fn.countAll<number>().as("n"))
    .executeTakeFirstOrThrow();
  const missing: string[] = [];
  // Reservoir sample of present blobs, so the whole list is never in memory.
  const reservoir: string[] = [];
  let present = 0;
  let distinct = 0;
  let after = "";
  for (;;) {
    const rows = await q
      .selectFrom("versions")
      .select("body_sha256")
      .distinct()
      .where("body_sha256", ">", after)
      .orderBy("body_sha256")
      .limit(pageSize)
      .execute();
    if (rows.length === 0) break;
    const shas = rows.map((r) => r.body_sha256);
    after = shas[shas.length - 1] as string;
    distinct += shas.length;
    const found = await inBatches(shas, (sha) => blobs.has(sha));
    shas.forEach((sha, i) => {
      if (!found[i]) {
        missing.push(sha);
        return;
      }
      present += 1;
      if (reservoir.length < sample) reservoir.push(sha);
      else {
        const j = Math.floor(random() * present);
        if (j < sample) reservoir[j] = sha;
      }
    });
  }

  const verdicts = await inBatches(reservoir, (sha) => intact(blobs, sha));
  const bad: { sha256: string; problem: BlobProblem["problem"] }[] = [
    ...missing.map((sha256) => ({ sha256, problem: "missing" as const })),
  ];
  reservoir.forEach((sha256, i) => {
    const v = verdicts[i];
    // A blob deleted between the two passes counts as missing.
    if (v === "missing" || v === "corrupt") bad.push({ sha256, problem: v });
  });

  // The versions that use each bad blob, a batch of hashes per query:
  // versions.body_sha256 has no index, so one query per blob would scan the
  // table once per problem.
  const uses = new Map<string, VersionUse[]>();
  const batch = Math.min(pageSize, USES_BATCH);
  for (let i = 0; i < bad.length; i += batch) {
    const shas = bad.slice(i, i + batch).map((b) => b.sha256);
    const rows = await q
      .selectFrom("versions")
      .select(["id", "page_id", "number", "body_sha256"])
      .where("body_sha256", "in", shas)
      .orderBy("page_id")
      .orderBy("number")
      .execute();
    for (const { body_sha256, ...use } of rows) {
      const list = uses.get(body_sha256) ?? [];
      list.push(use);
      uses.set(body_sha256, list);
    }
  }
  const problems: BlobProblem[] = bad.map((b) => ({ ...b, versions: uses.get(b.sha256) ?? [] }));
  problems.sort((a, b) => a.sha256.localeCompare(b.sha256));
  return {
    ok: problems.length === 0,
    versions: Number(counted.n),
    blobs: distinct,
    rehashed: reservoir.length,
    problems,
  };
}

export interface ServerVerifyReport extends VerifyReport {
  database: "sqlite" | "pg";
  blob_store: "disk" | "s3";
  /**
   * SQLite's `PRAGMA quick_check` output, `["ok"]` when the file is sound;
   * null on Postgres. Anything else makes the report fail.
   */
  quick_check: string[] | null;
}

/** For tests: the HTTP client the S3 store uses. */
export interface VerifyDeps {
  fetch?: typeof fetch;
}

/**
 * The restored file can't be used as an awiki database at all. Not retryable:
 * running again gives the same answer, so it is a verdict on the backup, the
 * same kind as a missing blob (exit 1), not an outage (§18.3, docs/errors.md).
 */
function unusableDatabase(file: string, why: string): AwikiError {
  return new AwikiError("internal", `${file} is not a usable awiki database: ${why}`, {
    hint: "The backup is damaged or this is the wrong file. Restore another backup to <dir>/awiki.sqlite and verify again.",
    details: {},
  });
}

const QUICK_CHECK_SHOWN = 5;

/**
 * Runs `PRAGMA quick_check` on a SQLite file and makes sure it holds an awiki
 * schema. Throws when the file can't even be read as a database.
 */
function checkSqliteFile(file: string): string[] {
  let raw: BetterSqlite3.Database | null = null;
  try {
    raw = new BetterSqlite3(file, { fileMustExist: true });
    raw.pragma("busy_timeout = 5000");
    const lines = (raw.pragma("quick_check") as { quick_check: string }[]).map(
      (r) => r.quick_check,
    );
    const versions = raw
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'versions'")
      .get();
    if (!versions) throw unusableDatabase(file, "it has no versions table.");
    return lines;
  } catch (err) {
    if (isAwikiError(err)) throw err;
    throw unusableDatabase(file, `${(err as Error).message}.`);
  } finally {
    raw?.close();
  }
}

/** Opens the database and blob store `awiki server` would use, without migrating, and verifies them. */
export async function verifyServer(
  start: StartConfig,
  options: VerifyOptions = {},
  deps: VerifyDeps = {},
): Promise<ServerVerifyReport> {
  let quickCheck: string[] | null = null;
  const file = sqlitePath(start);
  if (!start.databaseUrl) {
    // openSqlite would create an empty database and verify it as "ok".
    if (!existsSync(file)) {
      throw new AwikiError("not_found", `No database at ${file}.`, {
        hint: "Pass the server's data directory with --data (or AWIKI_DATA / the config file).",
        details: { field: "data", reason: "missing" },
      });
    }
    quickCheck = checkSqliteFile(file);
  }
  if (!start.s3 && !existsSync(start.blobsDir)) {
    throw new AwikiError("not_found", `No blob directory at ${start.blobsDir}.`, {
      hint: "Pass it with --blobs disk:<dir> (or AWIKI_BLOBS / the config file).",
      details: { field: "blobs", reason: "missing" },
    });
  }
  const blobs = start.s3
    ? new S3BlobStore({ ...start.s3, ...(deps.fetch ? { fetch: deps.fetch } : {}) })
    : new DiskBlobStore(start.blobsDir);
  if (start.s3) {
    // A wrong or missing bucket answers every HEAD with 404, which would read
    // as "every blob is missing". Prove the bucket is there first. (The disk
    // store's ready() also wants write access, which a read-only restore
    // check doesn't need; the directory check above covers it.)
    try {
      await blobs.ready();
    } catch (err) {
      throw new AwikiError(
        "unavailable",
        `Can't reach the blob bucket ${start.s3.bucket}: ${(err as Error).message}`,
        {
          hint: "Check the bucket name, endpoint and credentials in --blobs / AWIKI_BLOBS and AWIKI_S3_*; nothing was verified.",
          details: { dependency: "s3" },
        },
      );
    }
  }
  const db: Db = start.databaseUrl
    ? openPostgres({
        url: start.databaseUrl,
        schema: start.databaseSchema,
        ...(start.databaseCa ? { ca: start.databaseCa } : {}),
        max: 4,
      })
    : openSqlite(file);
  const sound = quickCheck === null || (quickCheck.length === 1 && quickCheck[0] === "ok");
  try {
    let report: VerifyReport;
    try {
      report = await verifyStore(db, blobs, options);
    } catch (err) {
      // A damaged file may fail as soon as the versions table is read.
      if (sound || isAwikiError(err)) throw err;
      throw unusableDatabase(
        file,
        `quick_check: ${(quickCheck ?? []).slice(0, QUICK_CHECK_SHOWN).join("; ")}`,
      );
    }
    return {
      ...report,
      ok: report.ok && sound,
      database: start.databaseUrl ? "pg" : "sqlite",
      blob_store: start.s3 ? "s3" : "disk",
      quick_check: quickCheck,
    };
  } finally {
    await db.close();
  }
}
