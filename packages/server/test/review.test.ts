import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { notesPath, type RunningReview, startReview } from "../src/review/index.js";

/** `fetch` won't set Host, so raw requests. */
function raw(url: string, headers: Record<string, string>): Promise<number> {
  return new Promise((ok, fail) => {
    const req = request(url, { headers }, (res) => {
      res.resume();
      ok(res.statusCode ?? 0);
    });
    req.on("error", fail);
    req.end();
  });
}

describe("local review server (§11.7)", () => {
  let dir: string;
  let file: string;
  let r: RunningReview;
  let page: string;

  // biome-ignore lint/suspicious/noExplicitAny: test JSON
  type Res = { status: number; json: any; headers: Headers };
  const send = async (method: string, path: string, headers: object, body?: unknown) => {
    const res = await fetch(`${r.url}${path}`, {
      method,
      redirect: "manual",
      headers: { ...(body ? { "content-type": "application/json" } : {}), ...headers },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, json, headers: res.headers } as Res;
  };
  const cookie = () => `awiki_review_${new URL(r.url).port}=${r.key}`;
  const you = (method: string, path: string, body?: unknown) =>
    send(method, `/api/v1${path}`, { cookie: cookie(), origin: r.url }, body);
  const agent = (method: string, path: string, body?: unknown) =>
    send(method, `/api/v1${path}`, { authorization: `Bearer ${r.key}` }, body);
  const wait = (body: object = {}) => agent("POST", "/review/wait", { timeout: 0, ...body });
  const start = async () => {
    r = await startReview({ file, pollMs: 10 });
    page = (await agent("GET", "/review/status")).json.page;
  };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "awiki-review-"));
    file = join(dir, "draft.html");
    await writeFile(file, "<h1>Draft</h1><p>p99 latency dropped by 18%.</p>");
    await start();
  });
  afterEach(async () => {
    await r.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("draws Mermaid diagrams in the draft as the server will", async () => {
    await writeFile(file, '<h1>Draft</h1><pre class="mermaid">flowchart LR\nA --&gt; B</pre>');
    await expect
      .poll(async () => {
        const res = await you("POST", `/pages/${page}/passes`);
        return (await fetch(res.json.url)).text();
      })
      .toMatch(/<figure class="awiki-diagram">.*<svg /);
  });

  it("lets in only the key's holder, on our host, from our origin", async () => {
    const path = `/pages/${page}/comments`;
    expect((await send("GET", `/api/v1${path}`, {})).status).toBe(401);
    expect((await send("GET", "/", {})).status).toBe(401);
    expect((await send("GET", `/?key=${r.key}x`, {})).status).toBe(401);
    expect((await send("GET", `/api/v1${path}?key=${r.key}`, {})).status).toBe(401);
    expect((await you("GET", path)).status).toBe(200);

    // A forged note from another site or from the sandboxed draft.
    for (const origin of ["https://evil.example", "null"]) {
      const res = await send("POST", `/api/v1${path}`, { cookie: cookie(), origin }, { body: "x" });
      expect(res.status, origin).toBe(401);
    }
    expect((await send("POST", `/api/v1${path}`, { cookie: cookie() }, { body: "x" })).status).toBe(
      401,
    );
    // DNS rebinding.
    const auth = { authorization: `Bearer ${r.key}` };
    expect(await raw(`${r.url}/api/v1/review/status`, { ...auth, host: "evil.example" })).toBe(421);
    expect(await raw(`${r.url}/api/v1/review/status`, auth)).toBe(200);

    // The printed address signs the browser in and drops the key from the URL.
    const opened = await send("GET", `/?key=${r.key}`, {});
    expect(opened.status).toBe(303);
    expect(opened.headers.get("location")).toBe("/");
    expect(opened.headers.get("set-cookie")).toMatch(/HttpOnly.*SameSite=Strict/);
  });

  it("serves the draft from another origin, with the content CSP and the bridge", async () => {
    const { json } = await you("POST", `/pages/${page}/passes`, {});
    expect(new URL(json.url).origin).not.toBe(r.url);
    expect(json.url).not.toContain(r.key.slice(0, 8));
    const res = await fetch(json.url);
    const html = await res.text();
    expect(html).toContain("p99 latency dropped by 18%.");
    expect(html).toContain(`data-parent-origin="${r.url}"`);
    expect(res.headers.get("content-security-policy")).toContain(`frame-ancestors ${r.url}`);
    expect((await fetch(json.url.replace(/\/c\/[^/]+/, "/c/nope"))).status).toBe(404);
  });

  it("gives each note to the agent once, and again after the person says more", async () => {
    expect((await wait()).status).toBe(204);
    const anchor = { type: "text", quote: { exact: "p99 latency dropped by 18%" } };
    const note = await you("POST", `/pages/${page}/comments`, { body: "Source?", anchor });
    expect(note.status).toBe(201);
    const got = await wait();
    expect(got.json.threads).toHaveLength(1);
    expect(got.json.threads[0]).toMatchObject({
      id: note.json.id,
      body: "Source?",
      anchor,
      author: { handle: "you" },
    });
    expect((await wait()).status).toBe(204);

    await you("POST", `/pages/${page}/comments`, {
      body: "The dashboard?",
      parent_id: note.json.id,
    });
    expect((await wait()).json.threads[0].replies[0].body).toBe("The dashboard?");
    // What the agent does itself is not news to it.
    await agent("POST", `/pages/${page}/comments`, { body: "Yes.", parent_id: note.json.id });
    expect((await wait()).status).toBe(204);

    const done = await agent("POST", `/comments/${note.json.id}/resolve`, { note: "Linked it" });
    expect(done.json).toMatchObject({
      state: "resolved",
      resolved: { by: { handle: "agent" }, note: "Linked it" },
    });
    await you("POST", `/comments/${note.json.id}/reopen`);
    expect((await wait()).json.threads).toHaveLength(1);

    const dropped = await you("POST", `/pages/${page}/comments`, { body: "Never mind" });
    await you("DELETE", `/comments/${dropped.json.id}`);
    expect((await wait()).status).toBe(204);
    expect((await you("POST", `/pages/${page}/comments`, { body: " " })).status).toBe(400);
  });

  it("wakes a waiting agent, and keeps a second session out until it takes over", async () => {
    const first = wait({ session: "a", timeout: 10 });
    await new Promise((ok) => setTimeout(ok, 50));
    const second = await wait({ session: "b" });
    expect(second.status).toBe(409);
    expect(second.json.error.details).toEqual({ reason: "owned", owner_session: "a" });
    await you("POST", `/pages/${page}/comments`, { body: "One" });
    expect((await first).json.threads[0].body).toBe("One");

    const ousted = wait({ session: "a", timeout: 10 });
    await new Promise((ok) => setTimeout(ok, 50));
    expect((await wait({ session: "b", takeover: true })).status).toBe(204);
    expect((await ousted).status).toBe(409);
  });

  it("announces a changed draft and survives a restart", async () => {
    const events = await fetch(`${r.url}/api/v1/pages/${page}/events`, {
      headers: { cookie: cookie() },
    });
    const reader = (events.body as ReadableStream<Uint8Array>).getReader();
    await you("POST", `/pages/${page}/comments`, { body: "Kept" });
    await writeFile(file, "<h1>Draft two</h1>");
    let seen = "";
    while (!seen.includes("page.published")) {
      const { value, done } = await reader.read();
      if (done) break;
      seen += new TextDecoder().decode(value);
    }
    expect(seen).toContain('"number":2');
    expect((await you("GET", `/pages/${page}`)).json.version).toMatchObject({
      number: 2,
      title: "Draft two",
    });
    await reader.cancel();

    expect((await agent("POST", "/review/stop")).status).toBe(200);
    await r.stopped;
    expect(await readFile(join(dir, ".awiki-review", ".gitignore"), "utf8")).toBe("*\n");
    const before = page;
    await start();
    expect(page).toBe(before);
    const { items } = (await you("GET", `/pages/${page}/comments`)).json;
    expect(items.map((t: { body: string }) => t.body)).toEqual(["Kept"]);
    // Never given to an agent before the restart.
    expect((await wait()).json.threads).toHaveLength(1);
  });

  it("refuses a notes file it can't read instead of overwriting it", async () => {
    await r.close();
    await writeFile(notesPath(file), "{ nope");
    await expect(startReview({ file })).rejects.toMatchObject({ code: "invalid_argument" });
    expect(await readFile(notesPath(file), "utf8")).toBe("{ nope");
    await rm(notesPath(file));
    await start();
  });

  it("stops by itself when nobody uses it", async () => {
    await r.close();
    r = await startReview({ file, pollMs: 10, idleMs: 30 });
    await r.stopped;
  });
});
