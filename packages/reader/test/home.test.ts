// @vitest-environment happy-dom
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it } from "vitest";
import { Home, publishHint, queryFor, updatedLabel } from "../src/home/Home.js";
import { type HomeInput, parseHomeInput } from "../src/home/input.js";

const input: HomeInput = {
  me: { handle: "alice", display_name: "Alice", role: "member", avatar_url: null },
  spaces: [
    { name: "alice", kind: "personal", can_edit: true },
    { name: "eng", kind: "team", can_edit: false },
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
    sent = [];
    folders = {};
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

  let folders: Record<string, unknown[]> = {};
  let sent: { method: string; url: string; body: unknown }[] = [];
  function fakeApi(pages: (url: URL) => { items: unknown[]; next_cursor: string | null }) {
    globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? "GET";
      sent.push({
        method,
        url,
        body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
      });
      const u = new URL(url, "http://x");
      const space = /^\/api\/v1\/spaces\/([^/]+)\/folders$/.exec(u.pathname)?.[1];
      let data: unknown;
      if (method !== "GET") data = method === "POST" ? { id: "fd_new", name: "x" } : null;
      else if (space) data = { items: folders[space] ?? [], next_cursor: null };
      else {
        urls.push(url);
        data = pages(u);
      }
      return new Response(data === null ? null : JSON.stringify(data), {
        status: data === null ? 204 : 200,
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
    const navButtons = [
      ...el.querySelectorAll<HTMLButtonElement>(".awiki-home-nav > ul > li > button:first-child"),
    ];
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

  it("shows folders, opens one, and files pages into it", async () => {
    const fd = (id: string, name: string, path: string, parent: string | null, depth: number) => ({
      id,
      space: { id: "sp_a", name: "alice" },
      parent_id: parent,
      name,
      path,
      depth,
    });
    folders = {
      alice: [
        fd("fd_aaaaaaaaaaaa", "Reports", "Reports", null, 1),
        fd("fd_bbbbbbbbbbbb", "Q4", "Reports/Q4", "fd_aaaaaaaaaaaa", 2),
      ],
      eng: [
        { ...fd("fd_cccccccccccc", "Specs", "Specs", null, 1), space: { id: "sp_e", name: "eng" } },
      ],
    };
    fakeApi(() => ({ items: [page(1)], next_cursor: null }));
    const el = await mount();
    const tree = [...el.querySelectorAll(".folders .folder-open")];
    expect(tree.map((b) => b.textContent)).toEqual(["Reports", "Q4", "Specs"]);
    // Only spaces the viewer can change offer "New folder".
    expect(el.querySelectorAll(".folder-new")).toHaveLength(1);

    act(() => (tree[1] as HTMLButtonElement).click());
    await flush();
    expect(urls.at(-1)).toBe("/api/v1/pages?limit=50&folder=fd_bbbbbbbbbbbb");
    expect(el.querySelector("h1")?.textContent).toBe("Q4");
    expect(el.querySelector(".crumbs")?.textContent).toBe("alice / Reports");
    expect(el.querySelector(".hint code")?.textContent).toBe(
      'awiki publish report.html --folder "Reports/Q4"',
    );

    // The row menu offers only folders in spaces the viewer can change.
    act(() => (el.querySelector(".row-menu-btn") as HTMLButtonElement).click());
    const items = [...el.querySelectorAll(".row-menu-list [role=menuitem]")];
    expect(items.map((b) => b.textContent)).toEqual(["Remove from this folder", "alice / Reports"]);
    act(() => (items[1] as HTMLButtonElement).click());
    await flush();
    expect(sent.at(-2)).toMatchObject({
      method: "PUT",
      url: `/api/v1/folders/fd_aaaaaaaaaaaa/pages/${page(1).id}`,
    });
    expect(el.querySelector(".note")?.textContent).toBe("Added to Reports.");

    // Delete asks first.
    const del = [...el.querySelectorAll<HTMLButtonElement>(".folder-actions button")].find(
      (b) => b.textContent === "Delete",
    );
    act(() => del?.click());
    expect(el.querySelector(".confirm legend")?.textContent).toContain("Pages stay");
    const yes = el.querySelector<HTMLButtonElement>(".confirm .danger");
    await act(async () => yes?.click());
    await flush();
    expect(
      sent.some((s) => s.method === "DELETE" && s.url === "/api/v1/folders/fd_bbbbbbbbbbbb"),
    ).toBe(true);
    expect(el.querySelector("h1")?.textContent).toBe("alice");
  });

  it("creates a folder from the sidebar", async () => {
    fakeApi(() => ({ items: [], next_cursor: null }));
    const el = await mount();
    act(() => (el.querySelector(".folder-new") as HTMLButtonElement).click());
    const field = el.querySelector<HTMLInputElement>(".folder-name input");
    expect(field?.getAttribute("aria-label")).toBe("New folder in alice");
    act(() => {
      (field as HTMLInputElement).value = "Plans/2027";
      field?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(field?.value).toBe("Plans2027"); // no "/" in names
    await act(async () => {
      el.querySelector(".folder-name")?.dispatchEvent(new Event("submit", { cancelable: true }));
    });
    await flush();
    expect(sent.find((s) => s.method === "POST")).toMatchObject({
      url: "/api/v1/spaces/alice/folders",
      body: { name: "Plans2027", parent_id: null },
    });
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
