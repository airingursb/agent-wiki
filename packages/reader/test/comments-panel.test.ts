// @vitest-environment happy-dom
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_DISPLAY } from "../src/display.js";
import type { ShellInput } from "../src/input.js";
import { App } from "../src/shell/App.js";

const PAGE = "pg_7f3k2m9qx0ab";
const T1 = "cm_2b6d9q4r7t1v";
const T2 = "cm_3c7e0r5s8v2w";
const T3 = "cm_4d8f1s6t9w3x";
const R1 = "cm_5e9g2t7v0x4y";

const alice = { handle: "alice", display_name: "Alice" };
const bob = { handle: "bob", display_name: '<img src=x onerror="alert(1)">' };
const base = { reactions: [], created_at: 1_766_000_000_000, edited_at: null, deleted: false };

function threads() {
  return [
    {
      ...base,
      id: T1,
      thread_id: T1,
      parent_id: null,
      author: bob,
      body: "<b>Source?</b>",
      anchor: { type: "text", quote: { exact: "p99 latency dropped by 18%" } },
      anchor_version: { id: "v_bbbbbbbbbbbb", number: 4 },
      state: "open",
      resolved: null,
      reactions: [{ name: "eyes", count: 1, mine: false }],
      replies: [{ ...base, id: R1, thread_id: T1, parent_id: T1, author: alice, body: "Grafana." }],
    },
    {
      ...base,
      id: T2,
      thread_id: T2,
      parent_id: null,
      author: alice,
      body: "Overall fine",
      anchor: { type: "page" },
      state: "open",
      resolved: null,
      replies: [],
    },
    {
      ...base,
      id: T3,
      thread_id: T3,
      parent_id: null,
      author: bob,
      body: "Old paragraph",
      anchor: { type: "text", quote: { exact: "gone now" } },
      anchor_version: { id: "v_aaaaaaaaaaaa", number: 2 },
      state: "open",
      resolved: null,
      replies: [],
    },
  ];
}

const input: ShellInput = {
  page: { id: PAGE, title: "Report", address: "awiki://alice/q4", visibility: "internal" },
  version: {
    id: "v_bbbbbbbbbbbb",
    number: 4,
    created_at: 1_766_000_000_000,
    author: alice,
  },
  content_url: "https://content.example.net/c/pass/index.html",
  display: DEFAULT_DISPLAY,
  share: null,
  viewer: { me: alice, can_comment: true, can_edit: true, can_manage: true },
};

type Call = { method: string; url: string; body: unknown };
let calls: Call[] = [];
const realFetch = globalThis.fetch;
const roots: HTMLElement[] = [];
afterEach(() => {
  globalThis.fetch = realFetch;
  calls = [];
  for (const root of roots.splice(0)) {
    render(null, root);
    root.remove();
  }
});

function fakeApi() {
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    if (url.startsWith("/api/v1/notifications"))
      return new Response(JSON.stringify({ items: [], next_cursor: null, unread: 0 }));
    const body = init.body ? JSON.parse(init.body as string) : undefined;
    calls.push({ method: init.method ?? "GET", url, body });
    const json = (status: number, data: unknown) =>
      new Response(JSON.stringify(data), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    if ((init.method ?? "GET") === "GET") return json(200, { items: threads(), next_cursor: null });
    if (init.method === "POST" && url.endsWith("/comments")) {
      return json(201, { ...base, id: "cm_6f0h3v8w1y5z", author: alice, body: body.body });
    }
    if (url.endsWith("/resolve")) return json(200, { ...threads()[0], state: "resolved" });
    return new Response(null, { status: 204 });
  }) as typeof fetch;
}

const flush = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });

async function mount(i: ShellInput = input) {
  fakeApi();
  const root = document.createElement("div");
  document.body.appendChild(root);
  roots.push(root);
  act(() => render(h(App, { input: i }), root));
  await flush();
  const iframe = root.querySelector("iframe") as HTMLIFrameElement;
  const sent: unknown[] = [];
  const frameWin = { postMessage: (m: unknown) => sent.push(m) };
  Object.defineProperty(iframe, "contentWindow", { value: frameWin });
  const fromPage = (data: Record<string, unknown>, source: unknown = frameWin) => {
    const ev = new Event("message");
    Object.assign(ev, { data: { awiki: 1, ...data }, source });
    act(() => {
      window.dispatchEvent(ev);
    });
  };
  return { root, sent, fromPage };
}

const toggle = (root: HTMLElement) =>
  root.querySelector(".awiki-comments-toggle") as HTMLButtonElement;

describe("comments in the shell (D32)", () => {
  it("opens at the thread in the address, once the page has placed it", async () => {
    location.hash = `#${T3}`;
    try {
      const { root, sent, fromPage } = await mount();
      expect(root.querySelector(".awiki-thread.active")?.textContent).toContain("Old paragraph");
      const early = { awiki: 1, type: "focus", id: T3 };
      expect(sent).not.toContainEqual(early);
      // The answer to the highlights sent before the threads loaded: the page
      // doesn't know this thread yet, so asking it to scroll there would be lost.
      fromPage({ type: "anchors", found: [], missing: [] });
      expect(sent).not.toContainEqual(early);
      fromPage({ type: "anchors", found: [{ id: T3, top: 300 }], missing: [] });
      expect(sent.filter((m) => (m as { type: string }).type === "focus")).toEqual([
        { awiki: 1, type: "focus", id: T3 },
      ]);
    } finally {
      location.hash = "";
    }
  });

  it("counts open threads, sends highlights, and lists threads as text in page order", async () => {
    const { root, sent, fromPage } = await mount();
    expect(calls[0]).toMatchObject({
      method: "GET",
      url: `/api/v1/pages/${PAGE}/comments?limit=200`,
    });
    expect(toggle(root).textContent).toContain("3");
    // The page asks for highlights when ready; only anchored threads are sent.
    fromPage({ type: "ready" });
    const hl = sent.filter((m) => (m as { type: string }).type === "highlight").at(-1) as {
      items: { id: string }[];
    };
    expect(hl.items.map((i) => i.id)).toEqual([T1, T3]);

    fromPage({ type: "anchors", found: [{ id: T1, top: 300 }], missing: [T3] });
    act(() => toggle(root).click());
    const panel = root.querySelector(".awiki-comments") as HTMLElement;
    const cards = [...panel.querySelectorAll(".awiki-thread")];
    expect(cards.map((c) => c.querySelector(".awiki-comment-body")?.textContent)).toEqual([
      "Overall fine",
      "<b>Source?</b>",
      "Old paragraph",
    ]);
    expect(panel.querySelector("b")).toBeNull();
    expect(panel.querySelector("img")).toBeNull();
    expect(panel.textContent).toContain('<img src=x onerror="alert(1)">');
    expect(panel.querySelector(".awiki-orphans")?.textContent).toContain(
      "No longer found in this version",
    );
    expect(panel.querySelector(".awiki-orphans a")?.getAttribute("href")).toBe(`/p/${PAGE}@2`);
  });

  it("turns a selection in the page into a draft only on a click in the shell (D11)", async () => {
    const { root, fromPage } = await mount();
    const anchor = { type: "text", quote: { exact: "p99 latency", prefix: "x", suffix: "y" } };
    fromPage({ type: "selection", anchor, rect: { x: 10, y: 40, w: 80, h: 16 } });
    const button = root.querySelector(".awiki-select-comment") as HTMLButtonElement;
    expect(button).not.toBeNull();
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
    act(() => button.click());
    const draft = root.querySelector(".awiki-draft") as HTMLElement;
    expect(draft.querySelector(".awiki-quote")?.textContent).toBe("p99 latency");
    const area = draft.querySelector("textarea") as HTMLTextAreaElement;
    act(() => {
      area.value = "Is this p95?";
      area.dispatchEvent(new Event("input"));
    });
    act(() => (draft.querySelector("form") as HTMLFormElement).requestSubmit());
    await flush();
    expect(calls.find((c) => c.method === "POST")).toEqual({
      method: "POST",
      url: `/api/v1/pages/${PAGE}/comments`,
      body: { body: "Is this p95?", version: "4", anchor },
    });
    expect(root.querySelector(".awiki-draft")).toBeNull();

    // A cleared selection removes the button; a fake message from elsewhere is ignored.
    fromPage({ type: "selection", anchor, rect: { x: 1, y: 1, w: 1, h: 1 } });
    fromPage({ type: "selection", anchor: null });
    expect(root.querySelector(".awiki-select-comment")).toBeNull();
    fromPage({ type: "selection", anchor, rect: { x: 1, y: 1, w: 1, h: 1 } }, window);
    expect(root.querySelector(".awiki-select-comment")).toBeNull();
  });

  it("opens the thread a reader clicks in the page, then resolves and reacts from the panel", async () => {
    const { root, sent, fromPage } = await mount();
    fromPage({ type: "thread-click", id: T1 });
    const active = root.querySelector(".awiki-thread.active") as HTMLElement;
    expect(active.textContent).toContain("<b>Source?</b>");
    expect(sent).toContainEqual({ awiki: 1, type: "focus", id: T1 });
    expect(calls.filter((c) => c.method !== "GET")).toHaveLength(0);

    const resolve = [...active.querySelectorAll("button")].find((b) => b.textContent === "Resolve");
    act(() => resolve?.click());
    await flush();
    expect(calls.find((c) => c.url.endsWith("/resolve"))).toMatchObject({
      method: "POST",
      url: `/api/v1/comments/${T1}/resolve`,
    });

    const eyes = active.querySelector(".awiki-reaction[title=eyes]") as HTMLButtonElement;
    act(() => eyes.click());
    await flush();
    expect(calls.find((c) => c.url.includes("/reactions/"))).toMatchObject({
      method: "PUT",
      url: `/api/v1/comments/${T1}/reactions/eyes`,
    });
  });

  it("offers nothing to write for readers who can't comment, and hides everything when off", async () => {
    const reader = {
      ...input,
      viewer: { me: null, can_comment: false, can_edit: false, can_manage: false },
    };
    const { root, fromPage } = await mount(reader);
    fromPage({
      type: "selection",
      anchor: { type: "text", quote: { exact: "x" } },
      rect: { x: 1, y: 1, w: 1, h: 1 },
    });
    expect(root.querySelector(".awiki-select-comment")).toBeNull();
    act(() => toggle(root).click());
    const panel = root.querySelector(".awiki-comments") as HTMLElement;
    expect(panel.querySelector("textarea")).toBeNull();
    expect(panel.querySelector(".awiki-page-comment")).toBeNull();
    expect(panel.querySelector("a[href^='/login']")).not.toBeNull();
    expect([...panel.querySelectorAll("button")].map((b) => b.textContent)).not.toContain("Delete");

    const off = await mount({ ...input, display: { ...DEFAULT_DISPLAY, comments: "off" } });
    expect(off.root.querySelector(".awiki-comments-toggle")).toBeNull();
  });
});
