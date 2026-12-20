// @vitest-environment happy-dom
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it } from "vitest";
import { Home, publishHint, queryFor, updatedLabel } from "../src/home/Home.js";
import { type HomeInput, parseHomeInput } from "../src/home/input.js";

const input: HomeInput = {
  me: { handle: "alice", display_name: "Alice", role: "member", avatar_url: null },
  spaces: [
    { name: "alice", kind: "personal" },
    { name: "eng", kind: "team" },
  ],
};

describe("parseHomeInput", () => {
  it("keeps valid input and drops malformed spaces", () => {
    expect(
      parseHomeInput({
        ...input,
        spaces: [...input.spaces, { name: 1, kind: "team" }, { name: "x", kind: "other" }, null],
      }),
    ).toEqual(input);
  });
  it.each([
    ["not an object", "x"],
    ["no me", { spaces: [] }],
    ["bad role", { ...input, me: { ...input.me, role: "owner" } }],
    ["empty handle", { ...input, me: { ...input.me, handle: "" } }],
    ["spaces not a list", { ...input, spaces: {} }],
  ])("rejects %s", (_n, raw) => {
    expect(parseHomeInput(raw)).toBeNull();
  });
});

describe("home helpers", () => {
  it("maps views and filters to API queries", () => {
    expect(queryFor({ type: "all" }, null, "")).toEqual({});
    expect(queryFor({ type: "mine" }, "md", "  plan ")).toEqual({
      owner: "me",
      kind: "md",
      q: "plan",
    });
    expect(queryFor({ type: "space", name: "eng" }, null, "")).toEqual({ space: "eng" });
    expect(queryFor({ type: "all" }, null, "x".repeat(300)).q).toHaveLength(200);
  });

  it("describes update times relative to now, then as dates", () => {
    const now = Date.UTC(2026, 11, 20, 12);
    expect(updatedLabel(now - 10_000, now)).toBe("just now");
    expect(updatedLabel(now - 5 * 60_000, now)).toMatch(/5 minutes ago/);
    expect(updatedLabel(now - 3 * 3_600_000, now)).toMatch(/3 hours ago/);
    expect(updatedLabel(now - 30 * 86_400_000, now)).not.toMatch(/ago/);
  });

  it("suggests the publish command for the current space", () => {
    expect(publishHint({ type: "space", name: "eng" })).toBe(
      "awiki publish report.html --space eng",
    );
    expect(publishHint({ type: "all" })).toBe("awiki publish report.html");
  });
});

describe("Home", () => {
  const realFetch = globalThis.fetch;
  const roots: HTMLElement[] = [];
  let urls: string[] = [];
  afterEach(() => {
    globalThis.fetch = realFetch;
    for (const r of roots.splice(0)) {
      render(null, r);
      r.remove();
    }
    urls = [];
  });

  const page = (n: number, over: Record<string, unknown> = {}) => ({
    id: `pg_${String(n).padStart(12, "a")}`,
    title: `Page ${n}`,
    kind: "html",
    visibility: "private",
    space: { name: "alice" },
    owner: { handle: "alice", display_name: "Alice" },
    live: { number: n },
    updated_at: Date.now() - n * 60_000,
    ...over,
  });

  function fakeApi(pages: (url: URL) => { items: unknown[]; next_cursor: string | null }) {
    globalThis.fetch = (async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify(pages(new URL(url, "http://x"))), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;
  }
  const flush = () =>
    act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  async function mount() {
    const root = document.createElement("div");
    document.body.appendChild(root);
    roots.push(root);
    act(() => render(h(Home, { input }), root));
    await flush();
    await flush();
    return root;
  }

  it("lists readable pages with titles as text and links to the reader", async () => {
    fakeApi(() => ({
      items: [
        page(1, { title: "<img src=x onerror=alert(1)>" }),
        page(2, { owner: { handle: "bo", display_name: "Bo" }, visibility: "public" }),
      ],
      next_cursor: null,
    }));
    const el = await mount();
    expect(urls[0]).toBe("/api/v1/pages?limit=50");
    const rows = el.querySelectorAll("tbody tr");
    expect(rows).toHaveLength(2);
    expect(rows[0]?.querySelector("a")?.textContent).toBe("<img src=x onerror=alert(1)>");
    expect(el.querySelector("tbody img")).toBeNull();
    expect(rows[0]?.querySelector("a")?.getAttribute("href")).toBe(`/p/${page(1).id}`);
    expect(rows[0]?.textContent).toContain("You");
    expect(rows[1]?.textContent).toContain("Bo");
    expect(rows[1]?.querySelector(".vis-public")?.textContent).toBe("Public");
  });

  it("filters by space, owner and kind through the API", async () => {
    fakeApi(() => ({ items: [], next_cursor: null }));
    const el = await mount();
    expect(el.querySelector(".empty")?.textContent).toBe("No pages here yet.");
    const navButtons = [...el.querySelectorAll<HTMLButtonElement>(".awiki-home-nav button")];
    expect(navButtons.map((b) => b.textContent)).toEqual(["All pages", "My pages", "alice", "eng"]);
    act(() => navButtons[3]?.click());
    await flush();
    expect(urls.at(-1)).toBe("/api/v1/pages?limit=50&space=eng");
    expect(el.querySelector("h1")?.textContent).toBe("eng");
    expect(el.querySelector(".hint code")?.textContent).toBe(
      "awiki publish report.html --space eng",
    );
    act(() => navButtons[1]?.click());
    await flush();
    const md = [...el.querySelectorAll<HTMLButtonElement>(".kinds button")].find(
      (b) => b.textContent === "Markdown",
    );
    act(() => md?.click());
    await flush();
    expect(urls.at(-1)).toBe("/api/v1/pages?limit=50&owner=me&kind=md");
    expect(md?.getAttribute("aria-pressed")).toBe("true");
    expect(el.querySelector(".empty")?.textContent).toBe("No pages match.");
  });

  it("loads more with the cursor and appends", async () => {
    fakeApi((u) =>
      u.searchParams.get("cursor") === "c2"
        ? { items: [page(3)], next_cursor: null }
        : { items: [page(1), page(2)], next_cursor: "c2" },
    );
    const el = await mount();
    const more = el.querySelector(".more") as HTMLButtonElement;
    act(() => more.click());
    await flush();
    expect(urls.at(-1)).toBe("/api/v1/pages?limit=50&cursor=c2");
    expect(el.querySelectorAll("tbody tr")).toHaveLength(3);
    expect(el.querySelector(".more")).toBeNull();
  });

  it("shows the viewer in the account menu", async () => {
    fakeApi(() => ({ items: [], next_cursor: null }));
    const el = await mount();
    const avatar = el.querySelector(".awiki-avatar") as HTMLButtonElement;
    expect(avatar.textContent).toBe("A");
    act(() => avatar.click());
    expect(el.querySelector("[role=menu]")?.textContent).toContain("@alice");
  });
});
