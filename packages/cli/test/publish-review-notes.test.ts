import { mkdir, readFile, writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { call, cli, clock, useRealServer } from "./helpers/real-server.js";

useRealServer();

const T = 1_766_000_000_000;
const note = (n: number, o: Record<string, unknown> = {}) => {
  const id = `cm_${String(n).padStart(12, "0")}`;
  return {
    id,
    parent_id: null,
    thread_id: id,
    by: "you",
    body: `note ${n}`,
    created_at: T + n,
    edited_at: null,
    deleted: false,
    anchor: { type: "page" },
    made_on: 1,
    resolved: null,
    ...o,
  };
};
const reply = (n: number, to: number, o: Record<string, unknown> = {}) => ({
  ...note(n),
  anchor: undefined,
  parent_id: `cm_${String(to).padStart(12, "0")}`,
  thread_id: `cm_${String(to).padStart(12, "0")}`,
  ...o,
});

async function draft(h: Awaited<ReturnType<typeof cli>>, notes: unknown[]) {
  await writeFile(h.file("d.html"), "<h1>Draft</h1><p>The p99 is 82 ms.</p>");
  await mkdir(h.file(".awiki-review"), { recursive: true });
  await writeFile(
    h.file(".awiki-review/d.html.json"),
    JSON.stringify({
      format: 1,
      file: "d.html",
      page_id: "pg_7f3k2m9qx0ab",
      number: 1,
      sha256: "",
      notes,
    }),
  );
}
type Thread = {
  body: { text: string };
  anchor: { type: string };
  anchor_version: { number: number };
  replies: { body: { text: string } }[];
};

describe("publish --with-review-notes (D22)", () => {
  const anchor = { type: "text", quote: { exact: "82 ms" } };
  const notes = [
    note(1, { body: "Which board?", anchor }),
    reply(2, 1, { by: "agent", body: "The ops one." }),
    reply(3, 1, { deleted: true, body: "" }),
    note(4, { body: "Done already", resolved: { by: "agent", note: null, at: T } }),
    note(5, { body: "Add a summary" }),
  ];

  it("posts open notes once, with anchors and replies", async () => {
    const a = await cli("alice");
    await draft(a, notes);
    const plan = await a.j("publish", "d.html", "--with-review-notes", "--dry-run");
    expect(plan.review_notes).toEqual({ open: 2 });
    const out = await a.j("publish", "d.html", "--with-review-notes");
    expect(out.review_notes).toEqual({ posted: 3, already: 0 });
    const threads = (await a.j("comments", "d.html")).items as Thread[];
    // The test clock stands still, so the order of the two is not fixed.
    expect(threads.map((t) => t.body.text).sort()).toEqual(["Add a summary", "Which board?"]);
    const board = threads.find((t) => t.body.text === "Which board?");
    expect(board).toMatchObject({ anchor: { type: "text" }, anchor_version: { number: 1 } });
    expect(board?.replies.map((r) => r.body.text)).toEqual(["Agent: The ops one."]);

    // Again, with one more note: only that one.
    clock.t += 60_000;
    await draft(a, [...notes, note(6, { body: "One more" })]);
    await writeFile(a.file("d.html"), "<h1>Draft 2</h1><p>The p99 is 82 ms.</p>");
    expect((await a.j("publish", "d.html", "--with-review-notes")).review_notes).toEqual({
      posted: 1,
      already: 3,
    });
    expect((await a.j("comments", "d.html")).items).toHaveLength(3);
  });

  it("keeps notes local without the flag, and has none without a review", async () => {
    const a = await cli("alice");
    await draft(a, notes);
    const plain = await a.j("publish", "d.html");
    expect(plain.review_notes).toBeUndefined();
    expect((await a.j("comments", "d.html")).items).toEqual([]);
    await writeFile(a.file("other.md"), "# Other\n");
    expect((await a.j("publish", "other.md", "--with-review-notes")).review_notes).toEqual({
      posted: 0,
      already: 0,
    });
    expect((await a.r("publish", "--stdin", "--with-review-notes", "--json")).code).toBe(2);
  });

  it("says the page is published when posting fails, and finishes on the next run", async () => {
    const a = await cli("alice");
    await draft(a, notes);
    const page = (await a.j("publish", "d.html")).page.id as string;
    let left = 1;
    const real = a.io.fetch;
    a.io.fetch = async (input, init) => {
      const posting = init?.method === "POST" && new URL(input).pathname.endsWith("/comments");
      if (posting && left-- <= 0) {
        return new Response(
          JSON.stringify({ error: { code: "forbidden", message: "Not now.", details: {} } }),
          { status: 403 },
        );
      }
      return real(input, init);
    };
    await writeFile(a.file("d.html"), "<h1>Two</h1><p>82 ms</p>");
    const failed = await a.r("publish", "d.html", "--with-review-notes", "--json");
    expect(failed.code).toBe(4);
    const { error } = JSON.parse(failed.stderr);
    expect(error.message).toContain("v2 is published, but 1 of the review notes");
    a.io.fetch = real;
    const again = await a.j("publish", "d.html", "--with-review-notes");
    expect(again).toMatchObject({ unchanged: true, review_notes: { posted: 2, already: 1 } });
    expect((await call(`/api/v1/pages/${page}`)).status).toBe(404); // still private
    expect(await readFile(a.file(".awiki-review/d.html.json"), "utf8")).toContain("Which board?");
  });
});
