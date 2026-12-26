/**
 * `awiki server verify` (§18.3): the restore check. Every blob a version body
 * (`versions.body_sha256`), a rendition (`renditions.markdown_sha256`,
 * `data_sha256`), a file of an app (`version_files.sha256`), an asset
 * (`assets.sha256`) or a PDF or cover (`version_exports.sha256`) names must be in the store (I3, §6.6), and a random sample of
 * those blobs is read back and re-hashed. Works on SQLite and Postgres, disk
 * and S3; it only reads, through the same `Db` and `BlobStore` the server
 * uses. A SQLite file is first run through `PRAGMA quick_check`. Avatars are
 * not checked; assets are, unless they were deleted.
 */
import { existsSync } from "node:fs";
import { AwikiError, isAwikiError } from "@awiki/core";
import { DiskBlobStore } from "../blobs/disk.js";
import { S3BlobStore } from "../blobs/s3.js";
import { type BlobStore, sha256Hex } from "../blobs/store.js";
import { type Db, openPostgres, openSqlite } from "../db/connect.js";
import { sqlitePath } from "./backup.js";
import type { StartConfig } from "./config.js";
import {
  checkPostgres,
  checkSqliteFile,
  classifyPostgresError,
  classifySqliteError,
  damagedDatabase,
  isDbError,
} from "./verify-db.js";

export const DEFAULT_VERIFY_SAMPLE = 100;

export interface VersionUse {
  id: string;
  page_id: string;
  number: number;
}

/** A rendition (of version `version_id`) that names the blob as its Markdown or its data. */
export interface RenditionUse {
  version_id: string;
  page_id: string;
  number: number;
  part: "markdown" | "data";
}

/** An asset with these bytes. */
export interface AssetUse {
  id: string;
  page_id: string | null;
}

/** A PDF or cover of version `version_id` (D47). */
export interface ExportUse {
  version_id: string;
  page_id: string;
  number: number;
  /** `cover`, or `pdf:<paper>`. */
  kind: string;
}

/** What can refer to a blob. */
export type BlobKind = "body" | "app_file" | "rendition" | "asset" | "export";

export interface BlobProblem {
  sha256: string;
  problem: "missing" | "corrupt";
  /** What refers to this blob, in this order: from the five lists below. */
  kinds: BlobKind[];
  /** The versions whose body is this blob. */
  versions: VersionUse[];
  /** The app versions that have this file (D45). */
  app_versions: VersionUse[];
  /** The renditions whose Markdown or data is this blob. */
  renditions: RenditionUse[];
  assets: AssetUse[];
  exports: ExportUse[];
}

export interface VerifyReport {
  ok: boolean;
  /** Version rows checked. */
  versions: number;
  /** Rendition rows checked. */
  renditions: number;
  /** Asset rows checked. */
  assets: number;
  /** Distinct blobs they name, files of apps, PDFs and covers included. */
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
/**
 * Hashes per `… in (…)` lookup of the rows that use bad blobs. The renditions
 * lookup binds them twice (Markdown and data): 1000 parameters, well under
 * SQLite's bound-parameter limit.
 */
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
  const renditionsCounted = await q
    .selectFrom("renditions")
    .select((eb) => eb.fn.countAll<number>().as("n"))
    .executeTakeFirstOrThrow();
  const assetsCounted = await q
    .selectFrom("assets")
    .select((eb) => eb.fn.countAll<number>().as("n"))
    .where("deleted_at", "is", null)
    .executeTakeFirstOrThrow();
  // Every column that names a blob, deduplicated by the union: a blob used by
  // a body and a rendition (a Markdown page's body can be its own Markdown
  // rendition) is checked, sampled and counted once.
  const referenced = q
    .selectFrom("versions")
    .select("body_sha256 as sha256")
    .union(q.selectFrom("version_files").select("sha256"))
    .union(q.selectFrom("renditions").select("markdown_sha256 as sha256"))
    .union(q.selectFrom("renditions").select("data_sha256 as sha256"))
    .union(q.selectFrom("assets").select("sha256").where("deleted_at", "is", null))
    .union(q.selectFrom("version_exports").select("sha256"));
  const missing: string[] = [];
  // Reservoir sample of present blobs, so the whole list is never in memory.
  const reservoir: string[] = [];
  let present = 0;
  let distinct = 0;
  let after = "";
  for (;;) {
    const rows = await q
      .selectFrom(referenced.as("r"))
      .select("r.sha256")
      .where("r.sha256", ">", after)
      .orderBy("r.sha256")
      .limit(pageSize)
      .execute();
    if (rows.length === 0) break;
    const shas = rows.map((r) => r.sha256);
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

  // The versions and renditions that use each bad blob, a batch of hashes per
  // query: none of the blob columns has an index, so one query per blob would
  // scan the tables once per problem.
  const bodyUses = new Map<string, VersionUse[]>();
  const fileUses = new Map<string, VersionUse[]>();
  const renditionUses = new Map<string, RenditionUse[]>();
  const assetUses = new Map<string, AssetUse[]>();
  const exportUses = new Map<string, ExportUse[]>();
  const add = <T>(map: Map<string, T[]>, sha: string, use: T) => {
    const list = map.get(sha) ?? [];
    list.push(use);
    map.set(sha, list);
  };
  const batch = Math.min(pageSize, USES_BATCH);
  for (let i = 0; i < bad.length; i += batch) {
    const shas = bad.slice(i, i + batch).map((b) => b.sha256);
    const versions = await q
      .selectFrom("versions")
      .select(["id", "page_id", "number", "body_sha256"])
      .where("body_sha256", "in", shas)
      .orderBy("page_id")
      .orderBy("number")
      .execute();
    for (const { body_sha256, ...use } of versions) add(bodyUses, body_sha256, use);
    const files = await q
      .selectFrom("version_files as f")
      .innerJoin("versions as v", "v.id", "f.version_id")
      .select(["f.sha256", "v.id", "v.page_id", "v.number"])
      .where("f.sha256", "in", shas)
      .orderBy("v.page_id")
      .orderBy("v.number")
      .execute();
    for (const { sha256, ...use } of files) add(fileUses, sha256, use);
    const renditions = await q
      .selectFrom("renditions as r")
      .innerJoin("versions as v", "v.id", "r.version_id")
      .select(["r.version_id", "v.page_id", "v.number", "r.markdown_sha256", "r.data_sha256"])
      .where((eb) => eb.or([eb("r.markdown_sha256", "in", shas), eb("r.data_sha256", "in", shas)]))
      .orderBy("v.page_id")
      .orderBy("v.number")
      .execute();
    const assets = await q
      .selectFrom("assets")
      .select(["id", "page_id", "sha256"])
      .where("sha256", "in", shas)
      .where("deleted_at", "is", null)
      .orderBy("id")
      .execute();
    for (const { sha256, ...use } of assets) add(assetUses, sha256, use);
    const exports = await q
      .selectFrom("version_exports as e")
      .innerJoin("versions as v", "v.id", "e.version_id")
      .select(["e.sha256", "e.version_id", "v.page_id", "v.number", "e.kind"])
      .where("e.sha256", "in", shas)
      .orderBy("v.page_id")
      .orderBy("v.number")
      .orderBy("e.kind")
      .execute();
    for (const { sha256, ...use } of exports) add(exportUses, sha256, use);
    const wanted = new Set(shas);
    for (const { markdown_sha256, data_sha256, ...use } of renditions) {
      if (wanted.has(markdown_sha256))
        add(renditionUses, markdown_sha256, { ...use, part: "markdown" as const });
      if (wanted.has(data_sha256))
        add(renditionUses, data_sha256, { ...use, part: "data" as const });
    }
  }
  const problems: BlobProblem[] = bad.map((b) => {
    const versions = bodyUses.get(b.sha256) ?? [];
    const renditions = renditionUses.get(b.sha256) ?? [];
    const kinds: BlobKind[] = [];
    if (versions.length) kinds.push("body");
    const app_versions = fileUses.get(b.sha256) ?? [];
    if (app_versions.length) kinds.push("app_file");
    if (renditions.length) kinds.push("rendition");
    const assets = assetUses.get(b.sha256) ?? [];
    if (assets.length) kinds.push("asset");
    const exports = exportUses.get(b.sha256) ?? [];
    if (exports.length) kinds.push("export");
    return { ...b, kinds, versions, app_versions, renditions, assets, exports };
  });
  problems.sort((a, b) => a.sha256.localeCompare(b.sha256));
  return {
    ok: problems.length === 0,
    versions: Number(counted.n),
    renditions: Number(renditionsCounted.n),
    assets: Number(assetsCounted.n),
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

const QUICK_CHECK_SHOWN = 5;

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
  // Never the URL: it may carry a password.
  const pgWhere = `Postgres schema ${start.databaseSchema}`;
  const classify = (err: unknown) =>
    start.databaseUrl ? classifyPostgresError(pgWhere, err) : classifySqliteError(file, err);
  let db: Db;
  try {
    db = start.databaseUrl
      ? openPostgres({
          url: start.databaseUrl,
          schema: start.databaseSchema,
          ...(start.databaseCa ? { ca: start.databaseCa } : {}),
          max: 4,
        })
      : openSqlite(file);
  } catch (err) {
    throw classify(err);
  }
  const sound = quickCheck === null || (quickCheck.length === 1 && quickCheck[0] === "ok");
  try {
    if (start.databaseUrl) await checkPostgres(db, pgWhere);
    let report: VerifyReport;
    try {
      report = await verifyStore(db, blobs, options);
    } catch (err) {
      if (isAwikiError(err)) throw err;
      // A damaged file may fail as soon as the versions table is read.
      if (!sound) {
        const lines = (quickCheck ?? []).filter((line) => line !== "ok");
        throw damagedDatabase(
          file,
          `quick_check: ${lines.slice(0, QUICK_CHECK_SHOWN).join("; ")}`,
          lines.length,
        );
      }
      // Database errors are sorted into the three kinds (verify-db.ts); the
      // blob store's own errors are left to the caller.
      if (isDbError(err)) throw classify(err);
      throw err;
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
