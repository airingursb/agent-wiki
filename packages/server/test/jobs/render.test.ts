import { renderPage } from "@awiki/core";
import { describe, expect, it } from "vitest";
import {
  type BlobRef,
  type BlobStore,
  enqueueRender,
  getJobByKey,
  JobWorker,
  jobHandlers,
  type RenderDeps,
  renderHandler,
  renderKey,
  renderVersion,
  sha256Hex,
} from "../../src/index.js";
import { RENDERER } from "../../src/rendition.js";
import { useApp } from "../http/app.js";
import { ENGINES } from "../store/harness.js";

const HTML = (n: number) =>
  `<!doctype html><html><head><title>Render ${n}</title></head><body>
<h1>Render ${n}</h1>
<h2>Numbers</h2><table><caption>Latency</caption><tr><th>p</th><th>ms</th></tr><tr><td>p50</td><td>${n}</td></tr></table>
<h2>Notes</h2><p>An image <img src="x.png"> without alt.</p>
<script type="application/json" id="cfg">{"n": ${n}}</script>
</body></html>`;

/** Counts writes and can abort a signal when the body is read. */
class SpyBlobs implements BlobStore {
  puts = 0;
  onGet: (() => void) | undefined;
  constructor(private readonly inner: BlobStore) {}
  put(bytes: Uint8Array): Promise<BlobRef> {
    this.puts += 1;
    return this.inner.put(bytes);
  }
  get(sha256: string) {
    this.onGet?.();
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
        diff: await get(`${base}/diff?from=1&mode=markdown`),
      };
    }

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
      await q
        .set({ renderer: RENDERER, markdown_sha256: row?.markdown_sha256 as string })
        .execute();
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

    it("skips a version that is gone and rejects a bad payload without naming a page", async () => {
      const signal = new AbortController().signal;
      expect(await renderVersion(deps(), "v_doesnotexist", signal)).toBe("gone");
      const run = { id: "job_x", key: "render:x", type: "render", attempt: 1, signal };
      await expect(renderHandler(deps()).run(null, run)).rejects.toThrow(/version_id/);
      await expect(renderHandler(deps()).run({ version_id: 3 }, run)).rejects.toThrow(/version_id/);
    });
  });
}
