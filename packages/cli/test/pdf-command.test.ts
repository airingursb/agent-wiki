import { readFile, writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { run } from "../src/run.js";
import { cli, useRealServer } from "./helpers/real-server.js";

useRealServer();

const PAGE = "pg_7f3k2m9qx0ab";
const V = { id: "v_7f3k2m9qx0ab", number: 3 };

/** A server that says `states` one after the other, then gives the file. */
async function fake(states: string[], argv: string[]) {
  const c = await cli("alice");
  const asked: { method: string; url: URL; body: unknown }[] = [];
  let slept = 0;
  const res = await run([...argv, "--json"], {
    ...c.io,
    env: { ...c.io.env, AWIKI_URL: "https://wiki.example.com", AWIKI_TOKEN: "awk_x" },
    sleep: async () => {
      slept++;
    },
    fetch: (async (url: string, init: RequestInit) => {
      const u = new URL(url);
      asked.push({
        method: init.method as string,
        url: u,
        body: init.body ? JSON.parse(String(init.body)) : null,
      });
      if (init.method === "GET") return new Response("%PDF-1.7");
      const state = states.length > 1 ? states.shift() : states[0];
      return Response.json({
        state,
        version: V,
        paper: "a4",
        landscape: false,
        size: 8,
        url: null,
      });
    }) as typeof fetch,
  });
  return { ...res, c, asked, slept: () => slept };
}

describe("awiki pdf", () => {
  it("waits for the version it started with and saves it", async () => {
    const f = await fake(["pending", "pending", "ready"], ["pdf", PAGE, "--out", "r.pdf"]);
    expect(f.code).toBe(0);
    expect(f.slept()).toBe(2);
    expect(f.asked.map((a) => a.body)).toEqual([{}, { version: V.id }, { version: V.id }, null]);
    expect(f.asked.at(-1)?.url.searchParams.get("version")).toBe(V.id);
    expect(JSON.parse(f.stdout)).toMatchObject({ page: PAGE, version: V, paper: "a4", size: 8 });
    expect(await readFile(f.c.file("r.pdf"), "utf8")).toBe("%PDF-1.7");
  });

  it("says when the page can't be printed, or takes too long", async () => {
    const failed = await fake(["failed"], ["pdf", `${PAGE}@2`, "--landscape", "--paper", "letter"]);
    expect(failed.code).toBe(7);
    expect(failed.asked[0]?.body).toEqual({ version: "2", paper: "letter", landscape: true });
    expect(JSON.parse(failed.stderr).error).toMatchObject({
      code: "unavailable",
      retryable: false,
      details: { reason: "failed" },
    });
    const slow = await fake(["pending"], ["pdf", PAGE]);
    expect(slow.code).toBe(7);
    expect(JSON.parse(slow.stderr).error.hint).toMatch(/run the same command again/);
  });

  it("tells a server without a browser apart, and checks the paper", async () => {
    const c = await cli("alice");
    await writeFile(c.file("r.html"), "<h1>R</h1>");
    await c.j("publish", "r.html");
    const none = await c.r("pdf", "r.html", "--json");
    expect(none.code).toBe(7);
    expect(JSON.parse(none.stderr).error.details).toEqual({ dependency: "chromium" });
    expect((await c.r("pdf", "r.html", "--paper", "a3", "--json")).code).toBe(2);
  });
});
