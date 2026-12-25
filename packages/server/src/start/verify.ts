/**
 * `awiki server verify` (§18.3): the restore check. Every `versions.body_sha256`
 * must name a blob in the store (I3, §6.6), and a random sample of those blobs
 * is read back and re-hashed. Works on SQLite and Postgres, disk and S3; it
 * only reads, through the same `Db` and `BlobStore` the server uses.
 */
import { existsSync } from "node:fs";
import { AwikiError, isAwikiError } from "@awiki/core";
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
  /** Distinct hashes read per query. */
  pageSize?: number;
}

const CONCURRENCY = 16;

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

  const problems: BlobProblem[] = [];
  for (const b of bad) {
    const versions = await q
      .selectFrom("versions")
      .select(["id", "page_id", "number"])
      .where("body_sha256", "=", b.sha256)
      .orderBy("page_id")
      .orderBy("number")
      .execute();
    problems.push({ ...b, versions });
  }
  problems.sort((a, b) => a.sha256.localeCompare(b.sha256));
  return {
    ok: problems.length === 0,
    versions: Number(counted.n),
    blobs: distinct,
    rehashed: reservoir.length,
    problems,
  };
}

/** Opens the database and blob store `awiki server` would use, without migrating, and verifies them. */
export async function verifyServer(
  start: StartConfig,
  options: VerifyOptions = {},
): Promise<VerifyReport & { database: "sqlite" | "pg"; blob_store: "disk" | "s3" }> {
  let db: Db;
  if (start.databaseUrl) {
    db = openPostgres({
      url: start.databaseUrl,
      schema: start.databaseSchema,
      ...(start.databaseCa ? { ca: start.databaseCa } : {}),
      max: 4,
    });
  } else {
    const file = sqlitePath(start);
    // openSqlite would create an empty database and verify it as "ok".
    if (!existsSync(file)) {
      throw new AwikiError("not_found", `No database at ${file}.`, {
        hint: "Pass the server's data directory with --data (or AWIKI_DATA / the config file).",
        details: { field: "data", reason: "missing" },
      });
    }
    db = openSqlite(file);
  }
  if (!start.s3 && !existsSync(start.blobsDir)) {
    await db.close();
    throw new AwikiError("not_found", `No blob directory at ${start.blobsDir}.`, {
      hint: "Pass it with --blobs disk:<dir> (or AWIKI_BLOBS / the config file).",
      details: { field: "blobs", reason: "missing" },
    });
  }
  const blobs = start.s3 ? new S3BlobStore(start.s3) : new DiskBlobStore(start.blobsDir);
  try {
    const report = await verifyStore(db, blobs, options);
    return {
      ...report,
      database: start.databaseUrl ? "pg" : "sqlite",
      blob_store: start.s3 ? "s3" : "disk",
    };
  } finally {
    await db.close();
  }
}
