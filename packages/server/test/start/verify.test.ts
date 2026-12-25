import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { KyselyPlugin } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DiskBlobStore } from "../../src/blobs/disk.js";
import type { BlobStore } from "../../src/blobs/store.js";
import { verifyStore } from "../../src/start/verify.js";
import { fakeS3, s3Store } from "../helpers/fake-s3.js";
import { ENGINES, useDb } from "../store/harness.js";
import { seedPages } from "./seed.js";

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
        expect(r).toEqual({ ok: true, versions: 4, blobs: 3, rehashed: 3, problems: [] });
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
            versions: seeded.versions
              .filter((v) => v.body_sha256 === sha)
              .map((v) => ({ id: v.id, page_id: v.page_id, number: v.number })),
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
        // Count the queries that read versions.
        const seen: string[] = [];
        const counting: KyselyPlugin = {
          transformQuery: (args) => {
            if (args.node.kind === "SelectQueryNode") seen.push(args.node.kind);
            return args.node;
          },
          transformResult: async (args) => args.result,
        };
        const db = { ...t.db(), kysely: t.db().kysely.withPlugin(counting) };

        const r = await verifyStore(db, store, { sample: 0 });
        expect(r.problems).toHaveLength(5);
        // count + one page of hashes + the empty page + one uses batch.
        expect(seen).toHaveLength(4);
        const byVersion = (sha: string) =>
          versions
            .filter((v) => v.body_sha256 === sha)
            .map((v) => ({ id: v.id, page_id: v.page_id, number: v.number }))
            .sort((a, b) => a.page_id.localeCompare(b.page_id) || a.number - b.number);
        expect(r.problems).toEqual(
          [...shas]
            .sort()
            .map((sha) => ({ sha256: sha, problem: "missing", versions: byVersion(sha) })),
        );

        // Batches of 2: three uses queries for five problems, same answer.
        seen.length = 0;
        const paged = await verifyStore(db, store, { sample: 0, pageSize: 2 });
        expect(paged.problems).toEqual(r.problems);
        // count + 3 full/partial pages + the empty page + 3 uses batches.
        expect(seen).toHaveLength(8);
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
