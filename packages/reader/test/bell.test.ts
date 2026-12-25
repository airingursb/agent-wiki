// @vitest-environment happy-dom
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it } from "vitest";
import { Bell, did, linkTo, type Notification } from "../src/bell/Bell.js";

const n = (i: number, over: Partial<Notification> = {}): Notification => ({
  id: `ev_${i}`,
  kind: "comment",
  created_at: 1_766_000_000_000 - i * 1000,
  unread: true,
  page: { id: "pg_7f3k2m9qx0ab", title: "<b>Plan</b>" },
  actor: { handle: "bob", display_name: "Bob" },
  thread: "cm_2b6d9q4r7t1v",
  excerpt: "<img src=x>",
  handoff: null,
  version: null,
  scope: null,
  ...over,
});

describe("Bell", () => {
  const realFetch = globalThis.fetch;
  const root = document.createElement("div");
  document.body.append(root);
  let sent: { url: string; body: unknown }[] = [];
  afterEach(() => {
    globalThis.fetch = realFetch;
    act(() => render(null, root));
    sent = [];
  });
  const flush = () =>
    act(async () => {
      for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 0));
    });
  async function mount(answer: (url: string) => unknown) {
    globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
      sent.push({ url, body: init.body ? JSON.parse(String(init.body)) : undefined });
      return new Response(JSON.stringify(answer(url)), { status: 200 });
    }) as typeof fetch;
    act(() => render(h(Bell, {}), root));
    await flush();
  }
  const button = () => root.querySelector(".awiki-bell > button") as HTMLButtonElement;

  it("shows the count, and on opening the list as text and marks it seen", async () => {
    let unread = 2;
    await mount((url) => {
      if (!url.endsWith("/read")) return { items: [n(1), n(2)], next_cursor: null, unread };
      unread = 0;
      return { unread };
    });
    expect(button().getAttribute("aria-label")).toBe("Notifications, 2 unread");
    act(() => button().click());
    await flush();
    expect(sent.at(-1)).toEqual({
      url: "/api/v1/notifications/read",
      body: { up_to: n(1).created_at },
    });
    const first = root.querySelector("li a") as HTMLAnchorElement;
    expect(first.querySelector(".what")?.textContent).toBe("Bob commented on <b>Plan</b>");
    expect(first.querySelector(".excerpt")?.textContent).toBe("<img src=x>");
    expect(root.querySelector("img")).toBeNull();
    expect(first.getAttribute("href")).toBe("/p/pg_7f3k2m9qx0ab#cm_2b6d9q4r7t1v");
    // The count is gone, the dots still say what was new.
    expect(button().getAttribute("aria-label")).toBe("Notifications");
    expect(root.querySelectorAll(".unread")).toHaveLength(2);
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(root.querySelector(".awiki-bell-list")).toBeNull();
  });

  it("loads older ones, and marks nothing when nothing is new", async () => {
    await mount((url) =>
      url.includes("cursor=c1")
        ? { items: [n(2, { unread: false })], next_cursor: null, unread: 0 }
        : { items: [n(1, { unread: false })], next_cursor: "c1", unread: 0 },
    );
    act(() => button().click());
    await flush();
    act(() => (root.querySelector(".more") as HTMLButtonElement).click());
    await flush();
    expect(root.querySelectorAll("li")).toHaveLength(2);
    expect(sent.some((s) => s.url.endsWith("/read"))).toBe(false);
  });

  it("words each kind and links to the page without a thread", () => {
    expect(did(n(1, { kind: "published", version: { number: 4 } }))).toBe("published v4 of");
    expect(did(n(1, { kind: "shared", scope: "edit" }))).toBe("invited you to edit");
    expect(did(n(1, { kind: "handoff_result", handoff: { state: "failed" } }))).toContain(
      "couldn't",
    );
    expect(did(n(1, { kind: "new-kind" }))).toBe("updated");
    expect(linkTo(n(1, { thread: null }))).toBe("/p/pg_7f3k2m9qx0ab");
    expect(linkTo(n(1, { thread: null, kind: "access_request", scope: "read" }))).toBe(
      "/p/pg_7f3k2m9qx0ab#share",
    );
  });
});
