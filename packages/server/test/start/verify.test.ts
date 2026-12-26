import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { KyselyPlugin } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DiskBlobStore } from "../../src/blobs/disk.js";
import type { BlobStore } from "../../src/blobs/store.js";
import type { AssetsTable, RenditionsTable, VersionsTable } from "../../src/db/schema.js";
import { verifyStore } from "../../src/start/verify.js";
import { linkFiles } from "../../src/store/app-files.js";
import { insertAsset, softDeleteAsset } from "../../src/store/assets.js";
import { recordBlob } from "../../src/store/blobs.js";
import { insertExport } from "../../src/store/exports.js";
import { transaction } from "../../src/store/tx.js";
import { fakeS3, s3Store } from "../helpers/fake-s3.js";
import { ENGINES, useDb } from "../store/harness.js";
import { seedPages, seedRenditions } from "./seed.js";

/** A blob store plus test-only ways to lose or damage a blob behind its back. */
interface Backend {
  name: string;
  open(): Promise<{
    store: BlobStore;
    remove(sha: string): Promise<void>;
    damage(sha: string): Promise<void>;
    close(): Promise<void>;
  }>;
}

const BACKENDS: Backend[] = [
  {
    name: "disk",
    async open() {
      const root = await mkdtemp(join(tmpdir(), "awiki-verify-"));
      const path = (sha: string) => join(root, sha.slice(0, 2), sha.slice(2, 4), sha);
      return {
        store: new DiskBlobStore(root),
        remove: (sha) => rm(path(sha)),
        damage: (sha) => writeFile(path(sha), "flipped bits"),
        close: () => rm(root, { recursive: true, force: true }),
      };
    },
  },
  {
    name: "s3",
    async open() {
      const fake = fakeS3();
      const key = (sha: string) => `blobs/${sha.slice(0, 2)}/${sha.slice(2, 4)}/${sha}`;
      return {
        store: s3Store(fake),
        remove: async (sha) => {
          fake.objects.delete(key(sha));
        },
        damage: async (sha) => {
          fake.objects.set(key(sha), new TextEncoder().encode("flipped bits"));
        },
        close: async () => {},
      };
    },
  },
];

for (const engine of ENGINES) {
  for (const backend of BACKENDS) {
    describe(`verifyStore on ${engine.name} with ${backend.name} blobs (§18.3, I3)`, () => {
      const t = useDb(engine);
      let b: Awaited<ReturnType<Backend["open"]>>;
      let seeded: Awaited<ReturnType<typeof seedPages>>;
      beforeAll(async () => {
        b = await backend.open();
        seeded = await seedPages(
          t.db(),
          t.clock,
          b.store,
          ["<p>a</p>", "<p>b</p>", "<p>c</p>"],
          true,
        );
      });
      afterAll(() => b.close());

      it("passes when every body is present and intact", async () => {
        const r = await verifyStore(t.db(), b.store);
        expect(r).toEqual({
          ok: true,
          versions: 4,
          renditions: 0,
          assets: 0,
          blobs: 3,
          rehashed: 3,
          problems: [],
        });
      });

      it("pages through the hashes and honours the sample size", async () => {
        const r = await verifyStore(t.db(), b.store, { sample: 2, pageSize: 1 });
        expect(r).toMatchObject({ ok: true, versions: 4, blobs: 3, rehashed: 2 });
        expect((await verifyStore(t.db(), b.store, { sample: 0 })).rehashed).toBe(0);
      });

      it("reports a missing blob with every version that uses it", async () => {
        const sha = seeded.shas[0] as string;
        await b.remove(sha);
        const r = await verifyStore(t.db(), b.store, { sample: 0 });
        expect(r.ok).toBe(false);
        expect(r.problems).toEqual([
          {
            sha256: sha,
            problem: "missing",
            kinds: ["body"],
            assets: [],
            exports: [],
            versions: seeded.versions
              .filter((v) => v.body_sha256 === sha)
              .map((v) => ({ id: v.id, page_id: v.page_id, number: v.number })),
            app_versions: [],
            renditions: [],
          },
        ]);
        expect(r.problems[0]?.versions).toHaveLength(2);
        await b.store.put(new TextEncoder().encode("<p>a</p>"));
        expect((await verifyStore(t.db(), b.store)).ok).toBe(true);
      });

      it("reports a corrupt blob when it is in the sample", async () => {
        const sha = seeded.shas[1] as string;
        await b.damage(sha);
        // Existence alone doesn't notice; re-hashing does.
        expect((await verifyStore(t.db(), b.store, { sample: 0 })).ok).toBe(true);
        const r = await verifyStore(t.db(), b.store, { sample: 10 });
        expect(r.ok).toBe(false);
        expect(r.problems.map((p) => [p.sha256, p.problem])).toEqual([[sha, "corrupt"]]);
        expect(r.problems[0]?.versions.map((v) => v.id)).toEqual([seeded.versions[1]?.id]);
      });
    });
  }
}

for (const engine of ENGINES) {
  for (const backend of BACKENDS) {
    describe(`verifyStore on ${engine.name} with ${backend.name} blobs: rendition blobs (#169)`, () => {
      const t = useDb(engine);
      let b: Awaited<ReturnType<Backend["open"]>>;
      let seeded: Awaited<ReturnType<typeof seedPages>>;
      let rows: RenditionsTable[];
      /** Every blob the database names: bodies plus both rendition parts. */
      let all: Set<string>;
      const use = (r: RenditionsTable, part: "markdown" | "data") => {
        const v = seeded.versions.find((x) => x.id === r.version_id) as VersionsTable;
        return { version_id: v.id, page_id: v.page_id, number: v.number, part };
      };
      /** Puts the original bytes back under `sha`. */
      const restore = async (sha: string, bytes: Uint8Array) => {
        await b.remove(sha).catch(() => {});
        await b.store.put(bytes);
      };
      beforeAll(async () => {
        b = await backend.open();
        seeded = await seedPages(t.db(), t.clock, b.store, [
          "<h1>One</h1><p>first</p>",
          "<h2>Two</h2><p>second</p>",
        ]);
        rows = await seedRenditions(
          t.db(),
          t.clock,
          b.store,
          seeded.versions.map((v) => v.id),
        );
        all = new Set([...seeded.shas, ...rows.flatMap((r) => [r.markdown_sha256, r.data_sha256])]);
        // Two bodies and two Markdown renditions, all different; HTML pages
        // have no data, so both renditions name the same data blob (`[]`).
        expect(all.size).toBe(5);
        expect(rows[0]?.data_sha256).toBe(rows[1]?.data_sha256);
      });
      afterAll(() => b.close());

      it("passes, counting and re-hashing the rendition blobs too", async () => {
        const r = await verifyStore(t.db(), b.store);
        expect(r).toEqual({
          ok: true,
          versions: 2,
          renditions: 2,
          assets: 0,
          blobs: 5,
          rehashed: 5,
          problems: [],
        });
      });

      it("reports a missing rendition Markdown blob with the rendition that uses it", async () => {
        const row = rows[0] as RenditionsTable;
        const sha = row.markdown_sha256;
        const bytes = (await b.store.get(sha)) as Uint8Array;
        await b.remove(sha);
        try {
          const r = await verifyStore(t.db(), b.store, { sample: 0 });
          expect(r.ok).toBe(false);
          expect(r.blobs).toBe(5);
          expect(r.problems).toEqual([
            {
              sha256: sha,
              problem: "missing",
              kinds: ["rendition"],
              assets: [],
              exports: [],
              versions: [],
              app_versions: [],
              renditions: [use(row, "markdown")],
            },
          ]);
        } finally {
          await restore(sha, bytes);
        }
        expect((await verifyStore(t.db(), b.store)).ok).toBe(true);
      });

      it("reports a corrupt rendition data blob with every rendition that uses it", async () => {
        const sha = (rows[1] as RenditionsTable).data_sha256;
        const bytes = (await b.store.get(sha)) as Uint8Array;
        await b.damage(sha);
        try {
          expect((await verifyStore(t.db(), b.store, { sample: 0 })).ok).toBe(true);
          const r = await verifyStore(t.db(), b.store, { sample: 10 });
          expect(r.ok).toBe(false);
          expect(r.problems).toEqual([
            {
              sha256: sha,
              problem: "corrupt",
              kinds: ["rendition"],
              assets: [],
              exports: [],
              versions: [],
              app_versions: [],
              renditions: rows
                .map((row) => use(row, "data"))
                .sort((x, y) => x.page_id.localeCompare(y.page_id)),
            },
          ]);
        } finally {
          await restore(sha, bytes);
        }
        expect((await verifyStore(t.db(), b.store)).ok).toBe(true);
      });

      it("pages through bodies and renditions together", async () => {
        const r = await verifyStore(t.db(), b.store, { pageSize: 1, sample: 0 });
        expect(r).toMatchObject({ ok: true, blobs: 5, rehashed: 0 });
        const row = rows[1] as RenditionsTable;
        const bytes = (await b.store.get(row.markdown_sha256)) as Uint8Array;
        await b.remove(row.markdown_sha256);
        try {
          const paged = await verifyStore(t.db(), b.store, { pageSize: 1, sample: 0 });
          expect(paged.problems.map((p) => [p.sha256, p.kinds])).toEqual([
            [row.markdown_sha256, ["rendition"]],
          ]);
        } finally {
          await restore(row.markdown_sha256, bytes);
        }
      });
    });
  }
}

for (const engine of ENGINES) {
  for (const backend of BACKENDS) {
    describe(`verifyStore on ${engine.name} with ${backend.name} blobs: asset blobs (#169)`, () => {
      const t = useDb(engine);
      let b: Awaited<ReturnType<Backend["open"]>>;
      let seeded: Awaited<ReturnType<typeof seedPages>>;
      /** On the page; owned only (no page); deleted. */
      let onPage: AssetsTable;
      let ownerOnly: AssetsTable;
      let deleted: AssetsTable;
      const bytesOf = new Map<string, Uint8Array>();
      /** Puts the original bytes back under `sha`. */
      const restore = async (sha: string) => {
        await b.remove(sha).catch(() => {});
        await b.store.put(bytesOf.get(sha) as Uint8Array);
      };
      const upload = async (text: string, pageId: string | null) => {
        const v = seeded.versions[0] as VersionsTable;
        const page = await t
          .db()
          .kysely.selectFrom("pages")
          .selectAll()
          .where("id", "=", v.page_id)
          .executeTakeFirstOrThrow();
        const bytes = new TextEncoder().encode(text);
        const ref = await b.store.put(bytes);
        bytesOf.set(ref.sha256, bytes);
        return transaction(t.db(), async (ctx) => {
          await recordBlob(ctx, ref.sha256, ref.size);
          return insertAsset(ctx, {
            sha256: ref.sha256,
            size: ref.size,
            mime: "image/png",
            filename: null,
            alt: null,
            ownerId: page.owner_id,
            spaceId: page.space_id,
            pageId,
          });
        });
      };
      const assetProblem = (a: AssetsTable, problem: "missing" | "corrupt") => ({
        sha256: a.sha256,
        problem,
        kinds: ["asset"],
        versions: [],
        app_versions: [],
        renditions: [],
        assets: [{ id: a.id, page_id: a.page_id }],
        exports: [],
      });
      beforeAll(async () => {
        b = await backend.open();
        seeded = await seedPages(t.db(), t.clock, b.store, ["<p>a</p>"]);
        const pageId = (seeded.versions[0] as VersionsTable).page_id;
        onPage = await upload("a picture", pageId);
        ownerOnly = await upload("a file of no page yet", null);
        deleted = await upload("a deleted picture", pageId);
        await transaction(t.db(), (ctx) => softDeleteAsset(ctx, deleted.id));
      });
      afterAll(() => b.close());

      it("passes, counting and re-hashing the blobs of assets that aren't deleted", async () => {
        expect(await verifyStore(t.db(), b.store)).toEqual({
          ok: true,
          versions: 1,
          renditions: 0,
          assets: 2,
          blobs: 3,
          rehashed: 3,
          problems: [],
        });
      });

      it("reports a missing asset blob with the asset and its page", async () => {
        await b.remove(onPage.sha256);
        try {
          const r = await verifyStore(t.db(), b.store, { sample: 0 });
          expect(r.ok).toBe(false);
          expect(r.problems).toEqual([assetProblem(onPage, "missing")]);
          // Keyset pages of one hash find it too.
          const paged = await verifyStore(t.db(), b.store, { sample: 0, pageSize: 1 });
          expect(paged.problems).toEqual(r.problems);
        } finally {
          await restore(onPage.sha256);
        }
        expect((await verifyStore(t.db(), b.store)).ok).toBe(true);
      });

      it("reports a corrupt asset blob when it is in the sample, page_id null off a page", async () => {
        await b.damage(ownerOnly.sha256);
        try {
          // Existence alone doesn't notice; re-hashing does.
          expect((await verifyStore(t.db(), b.store, { sample: 0 })).ok).toBe(true);
          const r = await verifyStore(t.db(), b.store, { sample: 10 });
          expect(r.ok).toBe(false);
          expect(r.problems).toEqual([assetProblem(ownerOnly, "corrupt")]);
        } finally {
          await restore(ownerOnly.sha256);
        }
        expect((await verifyStore(t.db(), b.store)).ok).toBe(true);
      });

      it("ignores the blob of a deleted asset", async () => {
        await b.remove(deleted.sha256);
        try {
          expect(await verifyStore(t.db(), b.store)).toMatchObject({
            ok: true,
            assets: 2,
            blobs: 3,
          });
        } finally {
          await restore(deleted.sha256);
        }
      });
    });
  }
}

for (const engine of ENGINES) {
  describe(`verifyStore on ${engine.name}: a blob shared by a body and a rendition`, () => {
    const t = useDb(engine);
    it("is checked and counted once, and lists both kinds of use", async () => {
      const root = await mkdtemp(join(tmpdir(), "awiki-verify-"));
      try {
        const store = new DiskBlobStore(root);
        const { versions, shas } = await seedPages(t.db(), t.clock, store, ["# Same", "other"]);
        const [first, second] = versions as [VersionsTable, VersionsTable];
        // The second version's rendition names the first version's body as
        // its Markdown (as a Markdown page's own rendition can).
        await seedRenditions(t.db(), t.clock, store, [second.id]);
        await t
          .db()
          .kysely.updateTable("renditions")
          .set({ markdown_sha256: first.body_sha256 })
          .where("version_id", "=", second.id)
          .execute();
        const clean = await verifyStore(t.db(), store);
        // Two bodies and the data blob; the shared one once.
        expect(clean).toMatchObject({
          ok: true,
          versions: 2,
          renditions: 1,
          assets: 0,
          blobs: 3,
          rehashed: 3,
        });

        const sha = shas[0] as string;
        await rm(join(root, sha.slice(0, 2), sha.slice(2, 4), sha));
        const r = await verifyStore(t.db(), store, { sample: 0 });
        expect(r.problems).toEqual([
          {
            sha256: sha,
            problem: "missing",
            kinds: ["body", "rendition"],
            assets: [],
            exports: [],
            versions: [{ id: first.id, page_id: first.page_id, number: 1 }],
            app_versions: [],
            renditions: [
              {
                version_id: second.id,
                page_id: second.page_id,
                number: 1,
                part: "markdown",
              },
            ],
          },
        ]);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  });
}

for (const engine of ENGINES) {
  describe(`verifyStore on ${engine.name}: the versions of bad blobs`, () => {
    const t = useDb(engine);
    it("are looked up a batch of hashes per query, not one query per blob", async () => {
      const root = await mkdtemp(join(tmpdir(), "awiki-verify-"));
      try {
        const store = new DiskBlobStore(root);
        const { shas, versions } = await seedPages(
          t.db(),
          t.clock,
          store,
          ["x1", "x2", "x3", "x4", "x5"],
          true,
        );
        await rm(root, { recursive: true, force: true });
        await mkdir(root);
        // Count the queries sent to the database (all reads). transformResult runs
        // once per executed query; transformQuery also runs for each subquery
        // builder (the union of blob columns).
        const seen: string[] = [];
        const counting: KyselyPlugin = {
          transformQuery: (args) => args.node,
          transformResult: async (args) => {
            seen.push("query");
            return args.result;
          },
        };
        const db = { ...t.db(), kysely: t.db().kysely.withPlugin(counting) };

        const r = await verifyStore(db, store, { sample: 0 });
        expect(r.problems).toHaveLength(5);
        // Three counts + one page of hashes + the empty page + one uses batch
        // (versions, app files, renditions, assets and exports).
        expect(seen).toHaveLength(10);
        const byVersion = (sha: string) =>
          versions
            .filter((v) => v.body_sha256 === sha)
            .map((v) => ({ id: v.id, page_id: v.page_id, number: v.number }))
            .sort((a, b) => a.page_id.localeCompare(b.page_id) || a.number - b.number);
        expect(r.problems).toEqual(
          [...shas].sort().map((sha) => ({
            sha256: sha,
            problem: "missing",
            kinds: ["body"],
            assets: [],
            exports: [],
            versions: byVersion(sha),
            app_versions: [],
            renditions: [],
          })),
        );

        // Batches of 2: three uses queries for five problems, same answer.
        seen.length = 0;
        const paged = await verifyStore(db, store, { sample: 0, pageSize: 2 });
        expect(paged.problems).toEqual(r.problems);
        // Three counts + 3 full/partial pages + the empty page + 3 uses batches of five queries.
        expect(seen).toHaveLength(22);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  });
}

for (const engine of ENGINES) {
  describe(`verifyStore on ${engine.name}: asset blobs (D44)`, () => {
    const t = useDb(engine);
    it("checks the files of assets that aren't deleted", async () => {
      const root = await mkdtemp(join(tmpdir(), "awiki-verify-"));
      try {
        const store = new DiskBlobStore(root);
        const { versions } = await seedPages(t.db(), t.clock, store, ["<p>a</p>"]);
        const page = await t
          .db()
          .kysely.selectFrom("pages")
          .selectAll()
          .where("id", "=", (versions[0] as VersionsTable).page_id)
          .executeTakeFirstOrThrow();
        const ref = await store.put(new TextEncoder().encode("a picture"));
        const asset = await transaction(t.db(), async (ctx) => {
          await recordBlob(ctx, ref.sha256, ref.size);
          return insertAsset(ctx, {
            sha256: ref.sha256,
            size: ref.size,
            mime: "image/png",
            filename: null,
            alt: null,
            ownerId: page.owner_id,
            spaceId: page.space_id,
            pageId: page.id,
          });
        });
        expect(await verifyStore(t.db(), store)).toMatchObject({ ok: true, assets: 1, blobs: 2 });
        await rm(join(root, ref.sha256.slice(0, 2), ref.sha256.slice(2, 4), ref.sha256));
        expect((await verifyStore(t.db(), store, { sample: 0 })).problems).toEqual([
          {
            sha256: ref.sha256,
            problem: "missing",
            kinds: ["asset"],
            versions: [],
            app_versions: [],
            renditions: [],
            assets: [{ id: asset.id, page_id: page.id }],
            exports: [],
          },
        ]);
        await transaction(t.db(), (ctx) => softDeleteAsset(ctx, asset.id));
        expect(await verifyStore(t.db(), store)).toMatchObject({ ok: true, assets: 0, blobs: 1 });

        // The same bytes as a file of an app (D45).
        const v = versions[0] as VersionsTable;
        await transaction(t.db(), (ctx) => linkFiles(ctx, v.id, [ref.sha256]));
        expect((await verifyStore(t.db(), store, { sample: 0 })).problems).toMatchObject([
          {
            sha256: ref.sha256,
            kinds: ["app_file"],
            app_versions: [{ id: v.id, page_id: v.page_id, number: v.number }],
            assets: [],
            exports: [],
          },
        ]);

        // And as a PDF of a version (D47).
        await transaction(t.db(), (ctx) =>
          insertExport(ctx, {
            version_id: v.id,
            kind: "pdf:a4",
            sha256: ref.sha256,
            size: 1,
            mime: "application/pdf",
          }),
        );
        expect((await verifyStore(t.db(), store, { sample: 0 })).problems).toMatchObject([
          {
            kinds: ["app_file", "export"],
            exports: [{ version_id: v.id, page_id: v.page_id, number: v.number, kind: "pdf:a4" }],
          },
        ]);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  });
}

describe("verifyStore sampling", () => {
  const engine = ENGINES[0] as (typeof ENGINES)[number];
  const t = useDb(engine);
  it("draws a uniform reservoir, so any blob can be the one re-hashed", async () => {
    const root = await mkdtemp(join(tmpdir(), "awiki-verify-"));
    try {
      const store = new DiskBlobStore(root);
      const bodies = Array.from({ length: 6 }, (_, i) => `body ${i}`);
      const { shas } = await seedPages(t.db(), t.clock, store, bodies);
      // Damage the blob that comes last in sha order.
      const bad = [...shas].sort().at(-1) as string;
      await writeFile(join(root, bad.slice(0, 2), bad.slice(2, 4), bad), "x");
      // Always replace slot 0: the last blob ends up sampled.
      const r = await verifyStore(t.db(), store, { sample: 1, random: () => 0 });
      expect(r.rehashed).toBe(1);
      expect(r.problems.map((p) => [p.sha256, p.problem])).toEqual([[bad, "corrupt"]]);
      // Never replace: the first blob stays, and the damage goes unnoticed.
      const r2 = await verifyStore(t.db(), store, { sample: 1, random: () => 0.999 });
      expect(r2).toMatchObject({ ok: true, rehashed: 1 });
      expect((await verifyStore(t.db(), store, { sample: 6 })).problems).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
