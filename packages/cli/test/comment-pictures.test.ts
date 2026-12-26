import { randomBytes } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { run } from "../src/run.js";
import { call, cli, SERVER, tokenFor, useRealServer } from "./helpers/real-server.js";

/** `awiki comments --images` (D48). */
useRealServer();

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...randomBytes(20)]);

async function commented() {
  const c = await cli("alice");
  await writeFile(c.file("chart.png"), PNG);
  const asset = await c.j("asset", "put", "chart.png");
  await writeFile(
    c.file("r.html"),
    `<section class="slide"><img src="${asset.url}"></section><section class="slide"><p id="a">x</p></section>`,
  );
  const { page } = await c.j("publish", "r.html");
  const token = await tokenFor("alice", ["read", "comment"]);
  const say = async (anchor: unknown) => {
    const res = await call(`/api/v1/pages/${page.id}/comments`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ body: "hm", anchor }),
    });
    return ((await res.json()) as { id: string }).id;
  };
  const image = { type: "image", src: asset.url, rect: { x: 0, y: 0, w: 0.5, h: 0.5 } };
  const ids = {
    image: await say(image),
    slide: await say({ type: "slide", index: 0, anchor: image }),
    gone: await say({ type: "image", src: "/assets/ast_000000000000" }),
    element: await say({ type: "element", css: "#a", tag: "p" }),
    text: await say({ type: "text", quote: { exact: "x" } }),
  };
  return { c, page: page.id as string, ids };
}

const byId = (items: { id: string }[]) =>
  Object.fromEntries(items.map((i) => [i.id, (i as { picture?: unknown }).picture]));

describe("awiki comments --images", () => {
  it("saves whole images when the server can't cut out the area", async () => {
    const { c, page, ids } = await commented();
    const r = await c.j("comments", page, "--images", "pics");
    const file = (id: string) => c.file(`pics/${id}.png`);
    expect(byId(r.items)).toEqual({
      [ids.image]: { file: file(ids.image), part: "whole" },
      [ids.slide]: { file: file(ids.slide), part: "whole" },
      [ids.gone]: null,
      [ids.element]: null,
      [ids.text]: undefined,
    });
    expect(await readFile(file(ids.image))).toEqual(PNG);
    expect((await readdir(c.file("pics"))).length).toBe(2);
    expect((await c.r("comments", page, "--images", "pics")).stdout).toContain(
      `picture (whole image): ${file(ids.image)}`,
    );
  });

  it("waits for the server's pictures", async () => {
    const { c, page, ids } = await commented();
    const asked = new Map<string, number>();
    const res = await run(["comments", page, "--images", "pics", "--json"], {
      ...c.io,
      fetch: async (url, init) => {
        const id = /\/comments\/(cm_\w+)\/crop$/.exec(url)?.[1];
        if (!id) return c.io.fetch(url, init);
        expect(url.startsWith(SERVER)).toBe(true);
        if (init.method === "GET") return new Response(`picture of ${id}`);
        const n = (asked.get(id) ?? 0) + 1;
        asked.set(id, n);
        const state = id === ids.element ? "failed" : n > 2 ? "ready" : "pending";
        return Response.json({ state });
      },
    });
    const pictures = byId(JSON.parse(res.stdout).items);
    expect(pictures[ids.gone]).toEqual({ file: c.file(`pics/${ids.gone}.png`), part: "anchor" });
    expect(pictures[ids.element]).toBeNull();
    expect(asked.get(ids.image)).toBe(3);
    expect(asked.get(ids.element)).toBe(1);
    expect(asked.has(ids.text)).toBe(false);
    expect(await readFile(c.file(`pics/${ids.slide}.png`), "utf8")).toBe(`picture of ${ids.slide}`);
  });
});
