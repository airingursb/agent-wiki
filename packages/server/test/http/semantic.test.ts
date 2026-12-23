import { describe, expect, it } from "vitest";
import { Embedder } from "../../src/index.js";
import { dot, length, quantise } from "../../src/search/embedder.js";
import { ENGINES } from "../store/harness.js";
import { CONFIG, ORIGIN, useApp } from "./app.js";

/** A "model" that knows three subjects; other words don't mean anything to it. */
const SUBJECTS = [/latency|slow|speed|延迟|慢/i, /cake|oven|bake/i, /invoice|refund/i];
const requests: { url: string; auth: string | null; body: { model: string; input: string[] } }[] =
  [];
let broken = false;
const fake = (async (url: string, init: RequestInit) => {
  const body = JSON.parse(String(init.body)) as { model: string; input: string[] };
  requests.push({ url, auth: new Headers(init.headers).get("authorization"), body });
  if (broken) return new Response("no: you sent secret text", { status: 500 });
  const data = body.input.map((text, index) => {
    const v = SUBJECTS.map((s) => (s.test(text) ? 1 : 0));
    return { index, embedding: v.some(Boolean) ? [...v, 0.2] : [0, 0, 0, 1] };
  });
  return new Response(JSON.stringify({ data: data.reverse() }), { status: 200 });
}) as unknown as typeof fetch;
const embedder = new Embedder(
  { url: "http://embed.test/v1", model: "toy", key: "k", dims: 0, min: 0.5 },
  fake,
);

describe("Embedder", () => {
  it("keeps directions in one byte per dimension", () => {
    const a = quantise([0.01, -0.02, 0.005]);
    expect([...a]).toEqual([64, -127, 32]);
    expect(dot(a, a) / length(a) ** 2).toBeCloseTo(1);
    expect(length(quantise([0, 0]))).toBe(0);
  });

  it("refuses answers of another shape, without repeating what they say", async () => {
    const answer = (body: unknown, status = 200) =>
      new Embedder(
        { url: "http://e.test", model: "m", key: null, dims: 2, min: 0 },
        (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch,
      ).embed(["private text"], 1000);
    await expect(answer({ data: [{ index: 0, embedding: [1, 0, 0] }] })).rejects.toThrow(
      /3 dimensions, not 2; set AWIKI_EMBEDDINGS_DIMS=0/,
    );
    await expect(answer({ data: [] })).rejects.toThrow(/another shape/);
    await expect(answer({ data: [{ index: 0, embedding: ["1", 0] }] })).rejects.toThrow(/shape/);
    await expect(answer({ error: "private text" }, 400)).rejects.toThrow(
      /^the embeddings server answered 400$/,
    );
  });
});

for (const engine of ENGINES) {
  describe(`semantic search on ${engine.name}`, () => {
    const t = useApp(engine, CONFIG, embedder);

    async function person() {
      const u = await t.user();
      const cookie = await t.signIn(u.handle);
      const send = (method: string, path: string, body?: unknown) =>
        t.call(method, `/api/v1${path}`, { cookie, origin: ORIGIN, body });
      return {
        ...u,
        send,
        async publish(title: string, content: string, o: Record<string, unknown> = {}) {
          const res = await send("POST", "/pages", { title, content, kind: "md", ...o });
          if (res.status !== 201) throw new Error(res.text);
          t.clock.advance(1000);
          return res.json.page.id as string;
        },
        async search(q: string, more = "") {
          await t.indexed();
          return (await send("GET", `/search?q=${encodeURIComponent(q)}${more}`)).json;
        },
      };
    }
    // biome-ignore lint/suspicious/noExplicitAny: response shape
    const ids = (g: any) => g.items.map((h: any) => h.page.id);

    it("finds pages that mean the same in other words, after the keyword matches", async () => {
      const a = await person();
      const zh = await a.publish("复盘", "# 复盘\n\n## 数据\n\n接口延迟下降了");
      const word = await a.publish("Speed notes", "how speed is measured");
      await a.publish("Recipes", "put the cake in the oven");
      const r = await a.search("speed");
      expect(ids(r.title)).toEqual([word]);
      expect(ids(r.semantic)).toEqual([zh]);
      expect(r.semantic.items[0]).toMatchObject({
        heading: "复盘 › 数据",
        snippet: { text: "接口延迟下降了", highlights: [] },
      });
      expect(ids((await a.search("speed", "&kind=html")).semantic)).toEqual([]);
      expect(ids((await a.search("refund")).semantic)).not.toContain(zh);
    });

    it("compares only pages the caller can read", async () => {
      const a = await person();
      const b = await person();
      const secret = await a.publish("S", "the invoice is late");
      const open = await a.publish("O", "an invoice", { visibility: "internal" });
      expect(ids((await a.search("refund")).semantic).sort()).toEqual([secret, open].sort());
      expect(ids((await b.search("refund")).semantic)).toEqual([open]);
      const related = await b.send("GET", `/pages/${open}/related`);
      expect(related.json.items.map((i: { page: { id: string } }) => i.page.id)).not.toContain(
        secret,
      );
    });

    it("sends text only, and only the sections that changed", async () => {
      const a = await person();
      requests.length = 0;
      const page = await a.publish("My title", "# One\n\ncake\n\n# Two\n\nslow");
      await t.indexed();
      expect(requests.map((r) => r.body.input)).toEqual([["One\ncake", "Two\nslow"]]);
      expect(requests[0]).toMatchObject({
        url: "http://embed.test/v1/embeddings",
        auth: "Bearer k",
      });
      expect(JSON.stringify(requests)).not.toContain(a.handle);
      requests.length = 0;
      await a.send("POST", `/pages/${page}/versions`, {
        content: "# One\n\ncake\n\n# Two\n\nrefund",
        force: true,
      });
      await t.indexed();
      expect(requests.map((r) => r.body.input)).toEqual([["Two\nrefund"]]);
      expect(ids((await a.search("invoice")).semantic)).toContain(page);
      expect(ids((await a.search("latency")).semantic)).not.toContain(page);
    });

    it("relates pages that are alike as a whole", async () => {
      const a = await person();
      const one = await a.publish("A", "bake the first");
      const two = await a.publish("B", "oven, second");
      await a.publish("C", "slow");
      await t.indexed();
      const { items } = (await a.send("GET", `/pages/${one}/related`)).json;
      const hit = items.find((i: { page: { id: string } }) => i.page.id === two);
      expect(hit.reasons[0]).toEqual({ type: "content", detail: "100% alike" });
      expect(items.every((i: { page: { title: string } }) => i.page.title !== "C")).toBe(true);
    });

    it("keeps keyword search when the embeddings server fails", async () => {
      const a = await person();
      broken = true;
      try {
        const page = await a.publish("Down", "quagga latency");
        const r = await a.search("quagga");
        expect(ids(r.body)).toEqual([page]);
        expect(r.semantic).toEqual({ items: [], more: false });
      } finally {
        broken = false;
      }
    });
  });
}
