import { randomBytes } from "node:crypto";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendVersion,
  createUser,
  type Database,
  type Db,
  DiskBlobStore,
  insertAsset,
  insertPage,
  migrate,
  openPostgres,
  openSqlite,
  recordBlob,
  renderVersion,
  transaction,
} from "@awiki/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Io } from "../src/context.js";
import { run } from "../src/run.js";

/**
 * `awiki server backup` and `awiki server verify` (§18.3, #151) through the
 * CLI, on SQLite and (with AWIKI_TEST_PG_URL) Postgres, disk blobs.
 */
const PG_URL = process.env.AWIKI_TEST_PG_URL;
const clock = { now: () => 1_766_000_000_000 };

function ioFor(cwd: string, env: Record<string, string> = {}): Io & { logs: string[] } {
  const logs: string[] = [];
  return {
    env: { XDG_CONFIG_HOME: join(cwd, "config"), XDG_STATE_HOME: join(cwd, "state"), ...env },
    cwd,
    home: cwd,
    hostname: "test-host",
    platform: "linux",
    fetch: async () => {
      throw new Error("no network in this test");
    },
    sleep: async () => {},
    now: clock.now,
    readStdin: async () => "",
    log: (line) => logs.push(line),
    openUrl: () => {},
    stdoutIsTTY: false,
    logs,
  };
}

interface Seeded {
  /** Body blobs, one per page. */
  shas: string[];
  /** The render job's rows, one per version. */
  renditions: Database["renditions"][];
  /** An image uploaded to the first page. */
  asset: Database["assets"];
  assetBytes: Uint8Array;
}

/**
 * Two pages, published the way the server does (blob first, then the rows),
 * each with the rendition the render job stores. HTML pages have no data, so
 * the two renditions share one data blob; plus an asset on the first page:
 * 6 blobs in all.
 */
async function seed(db: Db, blobs: DiskBlobStore): Promise<Seeded> {
  const { user, space } = await transaction(
    db,
    (ctx) => createUser(ctx, { handle: `u${randomBytes(3).toString("hex")}`, displayName: "U" }),
    clock,
  );
  const shas: string[] = [];
  const renditions: Database["renditions"][] = [];
  const pages: string[] = [];
  for (const body of ["<p>first</p>", "<p>second</p>"]) {
    const ref = await blobs.put(new TextEncoder().encode(body));
    shas.push(ref.sha256);
    const v = await transaction(
      db,
      async (ctx) => {
        await recordBlob(ctx, ref.sha256, ref.size);
        const page = await insertPage(ctx, {
          spaceId: space.id,
          slug: `p${randomBytes(3).toString("hex")}`,
          title: "T",
          kind: "html",
          ownerId: user.id,
          visibility: "private",
        });
        pages.push(page.id);
        return appendVersion(ctx, page, {
          kind: "html",
          title: "T",
          bodySha256: ref.sha256,
          bodySize: ref.size,
          authorId: user.id,
          baseVersionId: null,
          forced: false,
          provenance: { actor_id: user.id },
        });
      },
      clock,
    );
    await renderVersion({ db, blobs, clock }, v.id, new AbortController().signal);
    renditions.push(
      await db.kysely
        .selectFrom("renditions")
        .selectAll()
        .where("version_id", "=", v.id)
        .executeTakeFirstOrThrow(),
    );
  }
  const assetBytes = new TextEncoder().encode("a picture");
  const ref = await blobs.put(assetBytes);
  const asset = await transaction(
    db,
    async (ctx) => {
      await recordBlob(ctx, ref.sha256, ref.size);
      return insertAsset(ctx, {
        sha256: ref.sha256,
        size: ref.size,
        mime: "image/png",
        filename: "a.png",
        alt: null,
        ownerId: user.id,
        spaceId: space.id,
        pageId: pages[0] as string,
      });
    },
    clock,
  );
  return { shas, renditions, asset, assetBytes };
}

const blobPath = (root: string, sha: string) => join(root, sha.slice(0, 2), sha.slice(2, 4), sha);

const engines = [
  { name: "sqlite" as const, schema: null as string | null },
  ...(PG_URL ? [{ name: "pg" as const, schema: `c_${randomBytes(5).toString("hex")}` }] : []),
];

for (const engine of engines) {
  describe(`awiki server verify / backup on ${engine.name}`, () => {
    let dir: string;
    let data: string;
    let blobsDir: string;
    let env: Record<string, string>;
    let shas: string[];
    let renditions: Database["renditions"][];
    let asset: Database["assets"];
    let assetBytes: Uint8Array;
    const verify = (...extra: string[]) =>
      run(
        ["server", "verify", "--data", data, "--blobs", `disk:${blobsDir}`, ...extra],
        ioFor(dir, env),
      );

    beforeAll(async () => {
      dir = await mkdtemp(join(tmpdir(), "awiki-ops-"));
      data = join(dir, "data");
      blobsDir = join(data, "blobs");
      await mkdir(blobsDir, { recursive: true });
      env =
        engine.schema && PG_URL
          ? { AWIKI_DATABASE_URL: PG_URL, AWIKI_DATABASE_SCHEMA: engine.schema }
          : {};
      const db =
        engine.schema && PG_URL
          ? openPostgres({ url: PG_URL, schema: engine.schema, max: 2 })
          : openSqlite(join(data, "awiki.sqlite"));
      try {
        await migrate(db);
        ({ shas, renditions, asset, assetBytes } = await seed(db, new DiskBlobStore(blobsDir)));
      } finally {
        await db.close();
      }
    });
    afterAll(async () => {
      await rm(dir, { recursive: true, force: true });
      if (engine.schema && PG_URL) {
        const db = openPostgres({ url: PG_URL, schema: engine.schema, max: 1 });
        await db.execScript(`DROP SCHEMA ${engine.schema} CASCADE`);
        await db.close();
      }
    });

    it("exits 0 when every blob is present and intact", async () => {
      const r = await verify("--json");
      expect(r.stderr).toBe("");
      expect(r.code).toBe(0);
      expect(JSON.parse(r.stdout)).toEqual({
        ok: true,
        versions: 2,
        renditions: 2,
        assets: 1,
        blobs: 6,
        rehashed: 6,
        problems: [],
        database: engine.name,
        blob_store: "disk",
        quick_check: engine.name === "sqlite" ? ["ok"] : null,
      });
      const human = await verify();
      expect(human.code).toBe(0);
      expect(human.stdout).toMatch(
        /^ok: 2 versions, 2 renditions, 1 assets, 6 blobs all present, 6 re-hashed/,
      );
    });

    it("exits 9 with verify_failed and lists a deleted blob", async () => {
      const sha = shas[0] as string;
      await rm(blobPath(blobsDir, sha));
      try {
        const r = await verify("--json");
        expect(r.code).toBe(9);
        // Hard rule 2: the standard error object on stderr, the report on stdout.
        expect(JSON.parse(r.stderr)).toEqual({
          error: {
            code: "verify_failed",
            message: "verify found 1 missing and 0 corrupt blobs.",
            hint: expect.stringMatching(/report on stdout/),
            next: [],
            request_id: null,
            details: {
              missing_blobs: 1,
              corrupt_blobs: 0,
              // Postgres has no quick_check.
              quick_check_problems: engine.name === "sqlite" ? 0 : null,
            },
            retryable: false,
          },
        });
        const report = JSON.parse(r.stdout);
        expect(report.ok).toBe(false);
        expect(report.problems).toEqual([
          {
            sha256: sha,
            problem: "missing",
            kinds: ["body"],
            assets: [],
            exports: [],
            app_versions: [],
            versions: [
              {
                id: expect.stringMatching(/^v_/),
                page_id: expect.stringMatching(/^pg_/),
                number: 1,
              },
            ],
            renditions: [],
          },
        ]);
        const human = await verify();
        expect(human.code).toBe(9);
        expect(human.stdout).toMatch(
          new RegExp(`missing body +${sha}  pg_\\S+ v1 \\(v_\\S+\\) body`),
        );
        expect(human.stdout).toMatch(/FAILED: 1 of 6 blobs missing or corrupt \(1 body\)/);
        expect(human.stderr).toMatch(
          /^error: verify found 1 missing and 0 corrupt blobs\.\n.*--json/,
        );
      } finally {
        await writeFile(blobPath(blobsDir, sha), "<p>first</p>");
      }
      expect((await verify()).code).toBe(0);
    });

    it("exits 9 with verify_failed and lists a corrupted blob", async () => {
      const sha = shas[1] as string;
      await writeFile(blobPath(blobsDir, sha), "<p>tampered</p>");
      try {
        const r = await verify("--json");
        expect(r.code).toBe(9);
        expect(JSON.parse(r.stdout).problems.map((p: { problem: string }) => p.problem)).toEqual([
          "corrupt",
        ]);
        expect(JSON.parse(r.stderr).error).toMatchObject({
          code: "verify_failed",
          message: "verify found 0 missing and 1 corrupt blob.",
          retryable: false,
          details: { missing_blobs: 0, corrupt_blobs: 1 },
        });
        expect((await verify()).stdout).toMatch(new RegExp(`corrupt body +${sha}  pg_`));
        // --sample 0 only checks existence, so it can't see the damage.
        expect((await verify("--sample", "0")).code).toBe(0);
      } finally {
        await writeFile(blobPath(blobsDir, sha), "<p>second</p>");
      }
    });

    it("exits 9 and lists a deleted rendition blob as kind rendition (#169)", async () => {
      const row = renditions[0] as Database["renditions"][number];
      const sha = row.markdown_sha256;
      const file = blobPath(blobsDir, sha);
      const bytes = await readFile(file);
      await rm(file);
      try {
        const r = await verify("--json");
        expect(r.code).toBe(9);
        expect(JSON.parse(r.stderr).error).toMatchObject({
          code: "verify_failed",
          message: "verify found 1 missing and 0 corrupt blobs.",
          details: { missing_blobs: 1, corrupt_blobs: 0 },
        });
        expect(JSON.parse(r.stdout).problems).toEqual([
          {
            sha256: sha,
            problem: "missing",
            kinds: ["rendition"],
            assets: [],
            exports: [],
            app_versions: [],
            versions: [],
            renditions: [
              {
                version_id: row.version_id,
                page_id: expect.stringMatching(/^pg_/),
                number: 1,
                part: "markdown",
              },
            ],
          },
        ]);
        const human = await verify();
        expect(human.code).toBe(9);
        expect(human.stdout).toMatch(
          new RegExp(`missing rendition +${sha}  pg_\\S+ v1 \\(${row.version_id}\\) markdown`),
        );
        expect(human.stdout).toMatch(/FAILED: 1 of 6 blobs missing or corrupt \(1 rendition\)/);
      } finally {
        await writeFile(file, bytes);
      }
      expect((await verify()).code).toBe(0);
    });

    it("exits 9 and lists a corrupted rendition data blob with both renditions (#169)", async () => {
      const sha = (renditions[0] as Database["renditions"][number]).data_sha256;
      // HTML pages have no data: both renditions name the same blob.
      expect(renditions[1]?.data_sha256).toBe(sha);
      const file = blobPath(blobsDir, sha);
      const bytes = await readFile(file);
      await writeFile(file, "tampered");
      try {
        const r = await verify("--json");
        expect(r.code).toBe(9);
        expect(JSON.parse(r.stderr).error).toMatchObject({
          code: "verify_failed",
          message: "verify found 0 missing and 1 corrupt blob.",
          details: { missing_blobs: 0, corrupt_blobs: 1 },
        });
        const [problem] = JSON.parse(r.stdout).problems;
        expect(problem).toMatchObject({ sha256: sha, problem: "corrupt", kinds: ["rendition"] });
        expect(problem.renditions.map((u: { version_id: string }) => u.version_id).sort()).toEqual(
          renditions.map((x) => x.version_id).sort(),
        );
        expect(problem.renditions.map((u: { part: string }) => u.part)).toEqual(["data", "data"]);
        expect((await verify()).stdout).toMatch(new RegExp(`corrupt rendition +${sha}  pg_`));
        expect((await verify("--sample", "0")).code).toBe(0);
      } finally {
        await writeFile(file, bytes);
      }
    });

    it("exits 9 and lists a deleted asset blob as kind asset, with its page (#169)", async () => {
      const file = blobPath(blobsDir, asset.sha256);
      await rm(file);
      try {
        const r = await verify("--json");
        expect(r.code).toBe(9);
        expect(JSON.parse(r.stderr).error).toMatchObject({
          code: "verify_failed",
          message: "verify found 1 missing and 0 corrupt blobs.",
          details: {
            missing_blobs: 1,
            corrupt_blobs: 0,
            quick_check_problems: engine.name === "sqlite" ? 0 : null,
          },
        });
        expect(JSON.parse(r.stdout).problems).toEqual([
          {
            sha256: asset.sha256,
            problem: "missing",
            kinds: ["asset"],
            versions: [],
            app_versions: [],
            renditions: [],
            assets: [{ id: asset.id, page_id: asset.page_id }],
            exports: [],
          },
        ]);
        const human = await verify();
        expect(human.code).toBe(9);
        expect(human.stdout).toMatch(
          new RegExp(`missing asset +${asset.sha256}  ${asset.id} on ${asset.page_id} asset`),
        );
        expect(human.stdout).toMatch(/FAILED: 1 of 6 blobs missing or corrupt \(1 asset\)/);
      } finally {
        await writeFile(file, assetBytes);
      }
      expect((await verify()).code).toBe(0);
    });

    it("exits 9 and lists a corrupted asset blob when it is re-hashed (#169)", async () => {
      const file = blobPath(blobsDir, asset.sha256);
      await writeFile(file, "tampered");
      try {
        const r = await verify("--json");
        expect(r.code).toBe(9);
        expect(JSON.parse(r.stderr).error).toMatchObject({
          code: "verify_failed",
          message: "verify found 0 missing and 1 corrupt blob.",
          details: { missing_blobs: 0, corrupt_blobs: 1 },
        });
        expect(JSON.parse(r.stdout).problems).toMatchObject([
          {
            sha256: asset.sha256,
            problem: "corrupt",
            kinds: ["asset"],
            assets: [{ id: asset.id, page_id: asset.page_id }],
          },
        ]);
        expect((await verify()).stdout).toMatch(
          new RegExp(`corrupt asset +${asset.sha256}  ${asset.id} on pg_`),
        );
        expect((await verify("--sample", "0")).code).toBe(0);
      } finally {
        await writeFile(file, assetBytes);
      }
    });

    it("rejects a bad --sample", async () => {
      const r = await verify("--sample", "lots", "--json");
      expect(r.code).toBe(2);
      expect(JSON.parse(r.stderr).error).toMatchObject({
        code: "invalid_argument",
        details: { field: "sample" },
      });
    });

    if (engine.name === "sqlite") {
      it("backs up online; the backup plus the original blobs verifies", async () => {
        const out = join(dir, "backups", "awiki-1.sqlite");
        await mkdir(join(dir, "backups"));
        const r = await run(["server", "backup", out, "--data", data, "--json"], ioFor(dir, env));
        expect(r.stderr).toBe("");
        expect(r.code).toBe(0);
        const result = JSON.parse(r.stdout);
        expect(result).toMatchObject({ out, blobs: { store: "disk", location: blobsDir } });
        expect(result.blobs.copy[0]).toBe(
          `rsync -a '${blobsDir}/' '${join(dir, "backups", "awiki-1-blobs")}/'`,
        );

        const again = await run(["server", "backup", out, "--data", data], ioFor(dir, env));
        expect(again.code).toBe(2);
        expect(again.stderr).toMatch(/already exists/);

        const restored = join(dir, "restored");
        await mkdir(restored);
        await copyFile(out, join(restored, "awiki.sqlite"));
        const v = await run(
          ["server", "verify", "--data", restored, "--blobs", `disk:${blobsDir}`, "--json"],
          ioFor(dir, env),
        );
        expect(v.code).toBe(0);
        expect(JSON.parse(v.stdout)).toMatchObject({
          ok: true,
          versions: 2,
          renditions: 2,
          assets: 1,
          blobs: 6,
        });

        const human = await run(
          ["server", "backup", join(dir, "backups", "awiki-2.sqlite"), "--data", data],
          ioFor(dir, env),
        );
        expect(human.code).toBe(0);
        expect(human.stdout).toContain("Blobs are not in the backup");
        expect(human.stdout).toContain(`rsync -a '${blobsDir}/'`);

        const noDir = await run(
          ["server", "backup", join(dir, "missing-dir", "b.sqlite"), "--data", data, "--json"],
          ioFor(dir, env),
        );
        expect(noDir.code).toBe(2);
        expect(JSON.parse(noDir.stderr).error).toMatchObject({
          code: "invalid_argument",
          details: { field: "out", reason: "parent_missing" },
        });
      });

      it("calls a restored file that isn't SQLite invalid_argument (exit 2)", async () => {
        const restored = join(dir, "garbage");
        await mkdir(restored);
        await writeFile(join(restored, "awiki.sqlite"), "not sqlite at all ".repeat(300));
        const r = await run(
          ["server", "verify", "--data", restored, "--blobs", `disk:${blobsDir}`, "--json"],
          ioFor(dir, env),
        );
        expect(r.code).toBe(2);
        expect(r.stdout).toBe("");
        expect(JSON.parse(r.stderr).error).toMatchObject({
          code: "invalid_argument",
          retryable: false,
          details: { field: "data", reason: "not_a_database" },
          message: expect.stringMatching(/not an awiki database/),
        });
      });

      it.skipIf(process.getuid?.() === 0)(
        "calls a database it can't open unavailable (exit 7)",
        async () => {
          const restored = join(dir, "locked-out");
          await mkdir(restored);
          const file = join(restored, "awiki.sqlite");
          await copyFile(join(data, "awiki.sqlite"), file);
          await chmod(file, 0o000);
          const r = await run(
            ["server", "verify", "--data", restored, "--blobs", `disk:${blobsDir}`, "--json"],
            ioFor(dir, env),
          );
          await chmod(file, 0o600);
          expect(r.code).toBe(7);
          expect(JSON.parse(r.stderr).error).toMatchObject({
            code: "unavailable",
            retryable: true,
            details: { dependency: "sqlite" },
          });
        },
      );

      it("needs a file name, and an existing database", async () => {
        const none = await run(["server", "backup", "--data", data, "--json"], ioFor(dir, env));
        expect(none.code).toBe(2);
        expect(JSON.parse(none.stderr).error.details).toEqual({ field: "out", reason: "missing" });
        const empty = await run(
          ["server", "verify", "--data", join(dir, "nope"), "--json"],
          ioFor(dir, env),
        );
        expect(empty.code).toBe(5);
        expect(JSON.parse(empty.stderr).error.details).toEqual({
          field: "data",
          reason: "missing",
        });
      });
    } else {
      it("refuses to back up Postgres and points at pg_dump", async () => {
        const r = await run(
          ["server", "backup", join(dir, "b.sqlite"), "--data", data, "--json"],
          ioFor(dir, env),
        );
        expect(r.code).toBe(2);
        const { error } = JSON.parse(r.stderr);
        expect(error).toMatchObject({
          code: "invalid_argument",
          details: { field: "database", reason: "postgres" },
        });
        expect(error.hint).toMatch(/pg_dump/);
      });
    }
  });
}

describe("awiki server help", () => {
  it("says verify checks bodies, renditions and assets, and describes the kinds", async () => {
    const help = await run(["server", "--help"], ioFor(tmpdir()));
    expect(help.stdout).toMatch(/version body \(versions\.body_sha256\), a file of an app/);
    expect(help.stdout).toMatch(/renditions\.markdown_sha256, data_sha256/);
    expect(help.stdout).toMatch(/an asset \(assets\.sha256, unless deleted\)/);
    expect(help.stdout).toMatch(/missing asset +3f2a… {2}ast_… on pg_… asset/);
    expect(help.stdout).toMatch(/Avatars are\s+not checked/);
    expect(help.stdout).toMatch(
      /kinds: \("body" \| "app_file" \| "rendition" \| "asset" \| "export"\)\[\]/,
    );
  });
});

describe("awiki server argument checks", () => {
  it("rejects unknown subcommands and --sample outside verify", async () => {
    const dir = await mkdtemp(join(tmpdir(), "awiki-ops-"));
    try {
      const io = { ...ioFor(dir), print: () => {}, waitForShutdown: async () => "SIGINT" };
      const bad = await run(["server", "restore", "--json"], io);
      expect(bad.code).toBe(2);
      expect(JSON.parse(bad.stderr).error.hint).toMatch(/backup, verify/);
      const sample = await run(["server", "--sample", "3", "--json"], io);
      expect(sample.code).toBe(2);
      expect(JSON.parse(sample.stderr).error.details).toEqual({
        field: "sample",
        reason: "unexpected",
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
