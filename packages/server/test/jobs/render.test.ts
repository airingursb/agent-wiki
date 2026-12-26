import { RENDITION_REVISION, renderPage, VERSION } from "@awiki/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PELE_VERSION } from "../../src/diagrams/index.js";
import {
  appendVersion,
  type BlobRef,
  type BlobStore,
  enqueueRender,
  getJobByKey,
  getVersion,
  JobWorker,
  jobHandlers,
  type RenderDeps,
  renderHandler,
  renderKey,
  renderVersion,
  sha256Hex,
  transaction,
} from "../../src/index.js";
import { RENDERER, readRendition } from "../../src/rendition.js";
import { useApp } from "../http/app.js";
import { ENGINES } from "../store/harness.js";

const HTML = (n: number) =>
  `<!doctype html><html><head><title>Render ${n}</title></head><body>
<h1>Render ${n}</h1>
<h2>Numbers</h2><table><caption>Latency</caption><tr><th>p</th><th>ms</th></tr><tr><td>p50</td><td>${n}</td></tr></table>
<h2>Notes</h2><p>An image <img src="x.png"> without alt.</p>
<script type="application/json" id="cfg">{"n": ${n}}</script>
</body></html>`;

/** Counts writes; hooks can abort a signal or fail while a blob is read or written. */
class SpyBlobs implements BlobStore {
  puts = 0;
  onGet: ((sha256: string) => void) | undefined;
  /** Called after the n-th put (1-based) has stored its bytes. */
  onPut: ((n: number) => void) | undefined;
  constructor(private readonly inner: BlobStore) {}
  async put(bytes: Uint8Array): Promise<BlobRef> {
    this.puts += 1;
    const ref = await this.inner.put(bytes);
    this.onPut?.(this.puts);
    return ref;
  }
  async get(sha256: string) {
    this.onGet?.(sha256);
    return this.inner.get(sha256);
  }
  has(sha256: string) {
    return this.inner.has(sha256);
  }
  ready() {
    return this.inner.ready();
  }
}

for (const engine of ENGINES) {
  describe(`render job on ${engine.name}`, () => {
    const a = useApp(engine);
    const deps = (blobs: BlobStore = a.blobs): RenderDeps => ({
      db: a.db(),
      blobs,
      clock: a.clock,
    });

    async function publishPage(n: number) {
      const u = await a.user();
      const cookie = await a.signIn(u.handle);
      const { secret: token } = await a.token(cookie, { name: "agent" });
      const res = await a.call("POST", "/api/v1/pages", {
        token,
        body: { content: HTML(n), kind: "html" },
      });
      expect(res.status).toBe(201);
      return { token, page: res.json.page, version: res.json.version };
    }

    const renditionRow = (versionId: string) =>
      a
        .ctx()
        .q.selectFrom("renditions")
        .selectAll()
        .where("version_id", "=", versionId)
        .executeTakeFirst();

    async function counts() {
      const q = a.ctx().q;
      const [r, b] = await Promise.all([
        q
          .selectFrom("renditions")
          .select((eb) => eb.fn.countAll().as("n"))
          .executeTakeFirst(),
        q
          .selectFrom("blobs")
          .select((eb) => eb.fn.countAll().as("n"))
          .executeTakeFirst(),
      ]);
      return { renditions: Number(r?.n), blobs: Number(b?.n) };
    }

    async function reads(token: string, pageId: string) {
      const get = async (path: string) => {
        const res = await a.call("GET", path, { token });
        expect(res.status).toBe(200);
        return res.json;
      };
      const base = `/api/v1/pages/${pageId}`;
      return {
        full: await get(`${base}/rendition`),
        section: await get(`${base}/rendition?section=numbers`),
        data: await get(`${base}/rendition?format=data`),
        checks: await get(`${base}/rendition?format=checks`),
      };
    }

    /** Stores bytes as a blob with its row, as the job would. */
    async function storeBlob(bytes: Uint8Array) {
      const ref = await a.blobs.put(bytes);
      await a
        .ctx()
        .q.insertInto("blobs")
        .values({ sha256: ref.sha256, size: ref.size, created_at: a.clock.now() })
        .onConflict((oc) => oc.column("sha256").doNothing())
        .execute();
      return ref.sha256;
    }

    const pointRow = (versionId: string, set: { markdown_sha256?: string; data_sha256?: string }) =>
      a.ctx().q.updateTable("renditions").where("version_id", "=", versionId).set(set).execute();

    afterEach(() => {
      vi.restoreAllMocks();
    });

    function drain() {
      return new JobWorker({
        db: a.db(),
        handlers: jobHandlers(deps()),
        clock: a.clock,
      }).drain();
    }

    it("schedules render:<version> with each new version, once", async () => {
      const { token, page, version: v1 } = await publishPage(1);
      const job = await getJobByKey(a.ctx(), renderKey(v1.id));
      expect(job).toMatchObject({ type: "render", state: "queued" });
      expect(JSON.parse(job?.payload ?? "null")).toEqual({ version_id: v1.id });
      expect(await enqueueRender(a.ctx(), v1.id)).toMatchObject({ id: job?.id, created: false });

      const v2 = (
        await a.call("POST", `/api/v1/pages/${page.id}/versions`, {
          token,
          body: { content: HTML(2), base_version: v1.id },
        })
      ).json.version;
      expect(await getJobByKey(a.ctx(), renderKey(v2.id))).toMatchObject({ state: "queued" });
    });

    it("reads give the same answer before and after the job, then from the stored copy", async () => {
      const { token, page, version } = await publishPage(3);
      expect(await renditionRow(version.id)).toBeUndefined();
      const before = await reads(token, page.id);
      expect(before.full).toMatchObject({ title: "Render 3", renderer: RENDERER });
      expect(before.full.data.length).toBeGreaterThan(0);
      expect(before.full.checks.length).toBeGreaterThan(0);
      // Reading computes but stores nothing; only the job writes.
      expect(await renditionRow(version.id)).toBeUndefined();

      expect(await drain()).toBeGreaterThan(0);
      expect(await getJobByKey(a.ctx(), renderKey(version.id))).toMatchObject({ state: "done" });
      const row = await renditionRow(version.id);
      const expected = renderPage("html", HTML(3));
      expect(row).toMatchObject({
        renderer: RENDERER,
        title: "Render 3",
        markdown_sha256: sha256Hex(new TextEncoder().encode(expected.markdown)),
        data_sha256: sha256Hex(new TextEncoder().encode(JSON.stringify(expected.data))),
      });
      expect(JSON.parse(row?.checks ?? "null")).toEqual(expected.checks);
      expect(await a.blobs.has(row?.markdown_sha256 ?? "")).toBe(true);

      expect(await reads(token, page.id)).toEqual(before);

      // Proof the stored copy is what is served: point the row at other Markdown.
      const marker = await a.blobs.put(new TextEncoder().encode("# Stored copy\n"));
      await a
        .ctx()
        .q.insertInto("blobs")
        .values({ sha256: marker.sha256, size: marker.size, created_at: a.clock.now() })
        .onConflict((oc) => oc.column("sha256").doNothing())
        .execute();
      const q = a.ctx().q.updateTable("renditions").where("version_id", "=", version.id);
      await q.set({ markdown_sha256: marker.sha256 }).execute();
      const served = await a.call("GET", `/api/v1/pages/${page.id}/rendition`, { token });
      expect(served.json.markdown).toBe("# Stored copy\n");
      // A copy from another renderer is not used: computed again.
      await q.set({ renderer: "core@0.0.0-old" }).execute();
      expect((await reads(token, page.id)).full).toEqual(before.full);
      // Same package version, earlier rendering code: not used either.
      expect(RENDERER).toBe(`core@${VERSION}+r${RENDITION_REVISION}+pele@${PELE_VERSION}`);
      for (const old of [
        `core@${VERSION}`,
        RENDERER.replace(`+r${RENDITION_REVISION}`, `+r${RENDITION_REVISION - 1}`),
      ]) {
        await q.set({ renderer: old }).execute();
        expect((await reads(token, page.id)).full).toEqual(before.full);
      }
      await q
        .set({ renderer: RENDERER, markdown_sha256: row?.markdown_sha256 as string })
        .execute();
    });

    it("diff in markdown mode gives the same answer before and after the job, from the stored copies", async () => {
      const { token, page, version: v1 } = await publishPage(7);
      const res = await a.call("POST", `/api/v1/pages/${page.id}/versions`, {
        token,
        body: { content: HTML(8), base_version: v1.id },
      });
      expect(res.status).toBe(201);
      const v2 = res.json.version;
      const diff = async () => {
        const r = await a.call("GET", `/api/v1/pages/${page.id}/diff?from=1&to=2&mode=markdown`, {
          token,
        });
        expect(r.status).toBe(200);
        return r.json;
      };

      const before = await diff();
      expect(before).toMatchObject({ identical: false, from: { number: 1 }, to: { number: 2 } });
      expect(before.unified).toMatch(/^-.*Render 7/m);
      expect(before.unified).toMatch(/^\+.*Render 8/m);

      await drain();
      expect(await renditionRow(v1.id)).toBeDefined();
      expect(await renditionRow(v2.id)).toBeDefined();
      expect(await diff()).toEqual(before);

      // Proof the diff reads the stored copy: point v1's row at other Markdown.
      await pointRow(v1.id, {
        markdown_sha256: await storeBlob(new TextEncoder().encode("# Stored copy\n")),
      });
      const served = await diff();
      expect(served.unified).toMatch(/^-# Stored copy$/m);
      expect(served.unified).not.toMatch(/^-.*Render 7/m);
    });

    it("a stored copy whose blob is missing is computed instead, and logged without the page", async () => {
      const { token, page, version } = await publishPage(9);
      const before = await reads(token, page.id);
      await drain();
      const log = vi.spyOn(console, "error").mockImplementation(() => {});

      // A blob row whose bytes are not in the store (lost, or never uploaded).
      const gone = sha256Hex(new TextEncoder().encode("gone"));
      await a
        .ctx()
        .q.insertInto("blobs")
        .values({ sha256: gone, size: 4, created_at: a.clock.now() })
        .execute();
      expect(await a.blobs.has(gone)).toBe(false);
      await pointRow(version.id, { markdown_sha256: gone });
      expect(await reads(token, page.id)).toEqual(before);
      expect(log).toHaveBeenCalled();
      for (const [m] of log.mock.calls) {
        expect(String(m)).toMatch(/^renditions: /);
        expect(String(m)).not.toContain(page.id);
        expect(String(m)).not.toContain(version.id);
        expect(String(m)).not.toContain("Render 9");
      }
    });

    it("a stored copy that can't be read (corrupt blob, bad JSON, storage error) is computed instead", async () => {
      const { token, page, version } = await publishPage(10);
      const before = await reads(token, page.id);
      await drain();
      const row = await renditionRow(version.id);
      const log = vi.spyOn(console, "error").mockImplementation(() => {});

      // Corrupt bytes under the Markdown blob's hash: the store's check throws.
      const inner = (a.blobs as unknown as { blobs: Map<string, Uint8Array> }).blobs;
      const md = row?.markdown_sha256 as string;
      const good = inner.get(md) as Uint8Array;
      inner.set(md, new TextEncoder().encode("corrupt Render 10"));
      await expect(a.blobs.get(md)).rejects.toThrow();
      expect(await reads(token, page.id)).toEqual(before);
      inner.set(md, good);

      // Data that is not JSON: the parse throws, and its message (which quotes the text) is not logged.
      await pointRow(version.id, {
        data_sha256: await storeBlob(new TextEncoder().encode("not json: Render 10")),
      });
      expect(await reads(token, page.id)).toEqual(before);
      await pointRow(version.id, { data_sha256: row?.data_sha256 as string });

      // The blob store fails (S3 or disk error) on the stored copy, not on the body.
      const failing = new SpyBlobs(a.blobs);
      failing.onGet = (sha) => {
        if (sha === md) throw new Error("connect ECONNREFUSED");
      };
      const msgs: string[] = [];
      const v = await getVersion(a.ctx(), version.id);
      if (!v) throw new Error("version missing");
      expect(await readRendition(a.ctx(), failing, v, (m) => msgs.push(m))).toEqual(
        renderPage("html", HTML(10)),
      );
      expect(msgs).toEqual([
        "renditions: a stored rendition could not be read (Error); computing it instead",
      ]);

      expect(log.mock.calls.length).toBeGreaterThanOrEqual(2);
      for (const [m] of log.mock.calls) {
        expect(String(m)).not.toContain(page.id);
        expect(String(m)).not.toContain(version.id);
        expect(String(m)).not.toContain("Render 10");
      }
      // And the stored copy is used again once it reads.
      expect(await readRendition(a.ctx(), a.blobs, v)).toEqual(renderPage("html", HTML(10)));
    });

    it("rolling back the publish transaction leaves no render job", async () => {
      const { page, version: v1 } = await publishPage(11);
      const live = await getVersion(a.ctx(), v1.id);
      const pageRow = await a
        .ctx()
        .q.selectFrom("pages")
        .selectAll()
        .where("id", "=", page.id)
        .executeTakeFirstOrThrow();
      if (!live) throw new Error("version missing");
      let id = "";
      await expect(
        transaction(
          a.db(),
          async (tx) => {
            const v = await appendVersion(tx, pageRow, {
              kind: live.kind,
              title: live.title,
              bodySha256: live.body_sha256,
              bodySize: live.body_size,
              authorId: live.author_id,
              baseVersionId: live.id,
              forced: false,
              provenance: { actor_id: live.author_id },
            });
            id = v.id;
            // Scheduled inside the transaction…
            expect(await getJobByKey(tx, renderKey(v.id))).toBeDefined();
            throw new Error("publish failed after the version row");
          },
          a.clock,
        ),
      ).rejects.toThrow(/publish failed/);
      // …so it goes with the rollback.
      expect(id).not.toBe("");
      expect(await getVersion(a.ctx(), id)).toBeUndefined();
      expect(await getJobByKey(a.ctx(), renderKey(id))).toBeUndefined();
    });

    it("running the job again changes nothing and writes nothing", async () => {
      const { version } = await publishPage(4);
      const spy = new SpyBlobs(a.blobs);
      expect(await renderVersion(deps(spy), version.id, new AbortController().signal)).toBe(
        "stored",
      );
      const row = await renditionRow(version.id);
      const after = await counts();
      const puts = spy.puts;

      expect(await renderVersion(deps(spy), version.id, new AbortController().signal)).toBe(
        "exists",
      );
      await renderHandler(deps(spy)).run(
        { version_id: version.id },
        {
          id: "job_x",
          key: renderKey(version.id),
          type: "render",
          attempt: 2,
          signal: new AbortController().signal,
        },
      );
      expect(spy.puts).toBe(puts);
      expect(await renditionRow(version.id)).toEqual(row);
      expect(await counts()).toEqual(after);
    });

    it("two attempts racing write one row with the same content", async () => {
      const { version } = await publishPage(5);
      const results = await Promise.all([
        renderVersion(deps(), version.id, new AbortController().signal),
        renderVersion(deps(), version.id, new AbortController().signal),
      ]);
      expect(results).toContain("stored");
      const rows = await a
        .ctx()
        .q.selectFrom("renditions")
        .selectAll()
        .where("version_id", "=", version.id)
        .execute();
      expect(rows).toHaveLength(1);
      expect(rows[0]?.markdown_sha256).toBe(
        sha256Hex(new TextEncoder().encode(renderPage("html", HTML(5)).markdown)),
      );
    });

    it("an aborted attempt writes nothing", async () => {
      const { version } = await publishPage(6);
      const before = await counts();
      const spy = new SpyBlobs(a.blobs);

      // Aborted before it starts (shutdown, or a lost lease).
      const early = new AbortController();
      early.abort(new Error("server shutting down"));
      await expect(renderVersion(deps(spy), version.id, early.signal)).rejects.toThrow(
        /shutting down/,
      );
      await expect(
        renderHandler(deps(spy)).run(
          { version_id: version.id },
          {
            id: "job_x",
            key: renderKey(version.id),
            type: "render",
            attempt: 1,
            signal: early.signal,
          },
        ),
      ).rejects.toThrow(/shutting down/);

      // Aborted mid-way, while the body is being read (a timeout).
      const late = new AbortController();
      spy.onGet = () => late.abort(new Error("timed out"));
      await expect(renderVersion(deps(spy), version.id, late.signal)).rejects.toThrow(/timed out/);

      expect(spy.puts).toBe(0);
      expect(await renditionRow(version.id)).toBeUndefined();
      expect(await counts()).toEqual(before);
      const md = sha256Hex(new TextEncoder().encode(renderPage("html", HTML(6)).markdown));
      expect(await a.blobs.has(md)).toBe(false);

      // The next attempt does the work.
      spy.onGet = undefined;
      expect(await renderVersion(deps(spy), version.id, new AbortController().signal)).toBe(
        "stored",
      );
    });

    it("an abort between the blob writes, or inside the transaction, commits no row", async () => {
      const { version } = await publishPage(12);
      const before = await counts();
      // Counts clock reads: the transaction's first write reads the clock.
      let nowCalls = 0;
      let onNow: (() => void) | undefined;
      const clock = {
        now: () => {
          nowCalls += 1;
          onNow?.();
          return a.clock.now();
        },
      };
      const attempt = (spy: SpyBlobs, signal: AbortSignal) =>
        renderVersion({ db: a.db(), blobs: spy, clock }, version.id, signal);

      // Aborted while the Markdown blob is written: the data blob is never written.
      const first = new AbortController();
      const s1 = new SpyBlobs(a.blobs);
      s1.onPut = (n) => n === 1 && first.abort(new Error("timed out at put 1"));
      await expect(attempt(s1, first.signal)).rejects.toThrow(/put 1/);
      expect(s1.puts).toBe(1);

      // Aborted while the data blob is written: no transaction is opened.
      const second = new AbortController();
      const s2 = new SpyBlobs(a.blobs);
      s2.onPut = (n) => n === 2 && second.abort(new Error("timed out at put 2"));
      nowCalls = 0;
      await expect(attempt(s2, second.signal)).rejects.toThrow(/put 2/);
      expect(s2.puts).toBe(2);
      expect(nowCalls).toBe(0);

      // Aborted inside the transaction, after its first write: rolled back.
      const third = new AbortController();
      onNow = () => third.abort(new Error("timed out in the transaction"));
      nowCalls = 0;
      await expect(attempt(new SpyBlobs(a.blobs), third.signal)).rejects.toThrow(/transaction/);
      expect(nowCalls).toBeGreaterThan(0);
      onNow = undefined;

      expect(await renditionRow(version.id)).toBeUndefined();
      expect(await counts()).toEqual(before);
      expect(await attempt(new SpyBlobs(a.blobs), new AbortController().signal)).toBe("stored");
    });

    it("skips a version that is gone and rejects a bad payload without naming a page", async () => {
      const signal = new AbortController().signal;
      expect(await renderVersion(deps(), "v_doesnotexist", signal)).toBe("gone");
      const run = { id: "job_x", key: "render:x", type: "render", attempt: 1, signal };
      await expect(renderHandler(deps()).run(null, run)).rejects.toThrow(/version_id/);
      await expect(renderHandler(deps()).run({ version_id: 3 }, run)).rejects.toThrow(/version_id/);
    });
  });
}
