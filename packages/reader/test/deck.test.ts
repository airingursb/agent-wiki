// @vitest-environment happy-dom
import { h } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ShellInput } from "../src/input.js";
import { clock, Speaker } from "../src/shell/Speaker.js";
import { moveFor, slideInHash } from "../src/shell/useDeck.js";
import { alice, fakeApi, flush, input, mountApp, mountNode, PAGE, write } from "./frame.js";

const deck: ShellInput = { ...input, version: { ...input.version, kind: "slides" } };
const SLIDES = {
  type: "slides",
  items: [
    { title: "Q4 <b>review</b>", notes: "Thank the team." },
    { title: "Latency", notes: "" },
    { title: "Costs", notes: "Down 12%.\nSay why." },
  ],
};
const thread = (id: string, anchor: unknown) => ({
  id,
  thread_id: id,
  parent_id: null,
  author: alice,
  body: "Someone else's words",
  anchor,
  anchor_version: { id: "v_bbbbbbbbbbbb", number: 4 },
  state: "open",
  resolved: null,
  replies: [],
  reactions: [],
  created_at: 1,
  edited_at: null,
  deleted: false,
});
const withThreads = (c: { method: string; path: string }) => {
  if (c.path.endsWith("/passes")) return { body: { url: "https://content.example.net/c/new/" } };
  if (c.path.includes("/comments") && c.method === "GET")
    return {
      body: {
        items: [
          thread("cm_2b6d9q4r7t1v", { type: "slide", index: 1 }),
          thread("cm_3c7e0r5s8v2w", { type: "text", quote: { exact: "p99" } }),
        ],
        next_cursor: null,
      },
    };
  return undefined;
};

beforeEach(() => {
  location.hash = "";
});
afterEach(() => vi.useRealTimers());

describe("slide numbers and keys", () => {
  it("reads the slide in the address", () => {
    expect(slideInHash("#slide-3")).toBe(2);
    for (const bad of ["", "#slide-0", "#slide-x", "#slide-99999", "#my-slide-3"])
      expect(slideInHash(bad)).toBeNull();
  });
  it("moves with the usual keys and stops at the ends", () => {
    expect(moveFor("ArrowRight", 0, 3)).toBe(1);
    expect(moveFor(" ", 2, 3)).toBe(2);
    expect(moveFor("ArrowLeft", 0, 3)).toBe(0);
    expect(moveFor("End", 0, 3)).toBe(2);
    expect(moveFor("c", 1, 3)).toBeNull();
  });
  it("shows the time spent", () => {
    expect(clock(65_000)).toBe("01:05");
    expect(clock(3_725_000)).toBe("1:02:05");
  });
});

describe("a deck in the shell (§14.3)", () => {
  it("shows the bar only for decks, whatever the page says", async () => {
    fakeApi();
    const page = await mountApp();
    page.fromPage(SLIDES);
    expect(page.root.querySelector(".awiki-deck")).toBeNull();
  });

  it("goes by the page's `present` setting", async () => {
    fakeApi();
    const off = await mountApp({ ...deck, display: { ...deck.display, present: "off" } });
    off.fromPage(SLIDES);
    expect(off.root.querySelector(".awiki-deck")).toBeNull();
    const on = await mountApp({ ...input, display: { ...input.display, present: "on" } });
    on.fromPage(SLIDES);
    expect(on.root.querySelector(".awiki-deck")).not.toBeNull();
  });

  it("moves the page while reading and presents on a click", async () => {
    fakeApi(withThreads);
    const d = await mountApp(deck);
    expect(d.root.querySelector(".awiki-deck")).toBeNull();
    d.fromPage(SLIDES);
    expect(d.root.querySelector(".awiki-deck .n")?.textContent).toBe("1 / 3");
    d.click("Next slide");
    expect(d.last("slide-to")).toEqual({ awiki: 1, type: "slide-to", index: 1 });
    d.fromPage({ type: "slide", index: 2 });
    expect(d.root.querySelector(".awiki-deck .n")?.textContent).toBe("3 / 3");
    d.click("Present");
    expect(d.last("present")).toEqual({ awiki: 1, type: "present", index: 2 });
    expect(d.root.querySelector(".awiki-shell")?.classList).toContain("presenting");
    d.key("ArrowLeft");
    expect(d.last("present")?.index).toBe(1);
    // Keys pressed inside the page arrive as messages.
    d.fromPage({ type: "key", key: "Home" });
    expect(d.last("present")?.index).toBe(0);
    d.key("Escape");
    expect(d.last("present")?.index).toBeNull();
    expect(d.root.querySelector(".awiki-shell")?.classList).not.toContain("presenting");
  });

  it("opens at the slide in the address", async () => {
    location.hash = "#slide-3";
    fakeApi();
    const d = await mountApp(deck);
    d.fromPage(SLIDES);
    expect(d.last("slide-to")?.index).toBe(2);
  });

  it("counts comments while presenting without showing them, and anchors a new one to the slide", async () => {
    const calls = fakeApi((c) =>
      c.method === "POST" && c.path.endsWith("/comments")
        ? { status: 201, body: { id: "cm_6f0h3v8w1y5z" } }
        : withThreads(c),
    );
    const d = await mountApp(deck);
    d.fromPage(SLIDES);
    d.fromPage({
      type: "anchors",
      found: [{ id: "cm_3c7e0r5s8v2w", top: 900, slide: 1 }],
      missing: [],
    });
    d.click("Present");
    d.key("ArrowRight");
    expect(d.button("Comment on this slide").textContent).toBe("2");
    d.key("c");
    expect(d.root.textContent).not.toContain("Someone else's words");
    // Moving on while writing doesn't move the comment.
    d.fromPage({ type: "slide", index: 2 });
    await write(d.root, "Is this p95?");
    expect(calls.find((c) => c.method === "POST" && c.path.endsWith("/comments"))?.body).toEqual({
      body: "Is this p95?",
      version: "4",
      anchor: { type: "slide", index: 1 },
    });
    expect(d.root.querySelector(".awiki-deck-comment")).toBeNull();
    expect(d.root.querySelector(".awiki-shell")?.classList).toContain("presenting");
  });

  it("comments on text selected while presenting", async () => {
    const calls = fakeApi(withThreads);
    const d = await mountApp(deck);
    d.fromPage(SLIDES);
    d.click("Present");
    const anchor = { type: "text", quote: { exact: "p99 fell" } };
    d.fromPage({ type: "selection", anchor, rect: { x: 1, y: 1, w: 9, h: 9 } });
    act(() => (d.root.querySelector(".awiki-select-comment") as HTMLElement).click());
    await write(d.root, "Source?");
    expect(
      calls.find((c) => c.method === "POST" && c.path.endsWith("/comments"))?.body,
    ).toMatchObject({
      anchor: { type: "slide", index: 0, anchor },
    });
  });

  it("shows every slide in the overview, titles as text", async () => {
    fakeApi(withThreads);
    const d = await mountApp(deck);
    d.fromPage(SLIDES);
    d.click("Overview");
    await flush();
    const all = d.root.querySelector(".awiki-overview") as HTMLElement;
    expect([...all.querySelectorAll(".name")].map((x) => x.textContent)).toEqual([
      "Q4 <b>review</b>",
      "Latency",
      "Costs",
    ]);
    act(() => (all.querySelectorAll(".thumb")[2] as HTMLElement).click());
    expect(d.root.querySelector(".awiki-overview")).toBeNull();
    expect(d.last("slide-to")?.index).toBe(2);
  });

  it("can't comment without the right to", async () => {
    fakeApi(withThreads);
    const d = await mountApp({ ...deck, viewer: { ...deck.viewer, can_comment: false } });
    d.fromPage(SLIDES);
    d.click("Present");
    d.key("c");
    expect(d.root.querySelector(".awiki-deck-comment")).toBeNull();
  });
});

/** Node's own doesn't deliver under happy-dom; e2e/slides.spec.ts uses the browser's. */
class Channel {
  static all = new Set<Channel>();
  onmessage: ((e: { data: unknown }) => void) | null = null;
  constructor(readonly name: string) {
    Channel.all.add(this);
  }
  postMessage(data: unknown) {
    for (const c of Channel.all)
      if (c !== this && c.name === this.name) setTimeout(() => c.onmessage?.({ data }));
  }
  close() {
    Channel.all.delete(this);
  }
}

describe("the speaker's window", () => {
  beforeEach(() => vi.stubGlobal("BroadcastChannel", Channel));
  afterEach(() => vi.unstubAllGlobals());

  it("doesn't tie together two people who only read the deck", async () => {
    fakeApi();
    const [a, b] = [await mountApp(deck), await mountApp(deck)];
    a.fromPage(SLIDES);
    b.fromPage(SLIDES);
    a.click("Next slide");
    await flush(20);
    expect(b.sent.filter((m) => m.type === "slide-to")).toEqual([]);
  });

  it("follows the show when opened late, instead of moving it", async () => {
    // Both windows share one address here; the show has moved on from it.
    location.hash = "#slide-3";
    fakeApi();
    const d = await mountApp(deck);
    d.fromPage(SLIDES);
    d.click("Present");
    d.click("Previous slide");
    const speaker = mountNode(h(Speaker, { input: deck }));
    await flush(20);
    expect(d.last("present")?.index).toBe(1);
    expect(speaker.querySelector(".awiki-speaker iframe")?.getAttribute("title")).toBe("Slide 2");
  });

  it("shows the notes as text and follows the show both ways", async () => {
    fakeApi(withThreads);
    const d = await mountApp(deck);
    d.fromPage(SLIDES);
    d.click("Present");
    const speaker = mountNode(h(Speaker, { input: deck }));
    const frame = speaker.querySelector("iframe") as HTMLIFrameElement;
    const win = { postMessage: () => {} };
    Object.defineProperty(frame, "contentWindow", { value: win });
    const ev = new Event("message");
    Object.assign(ev, { data: { awiki: 1, ...SLIDES }, source: win });
    act(() => {
      window.dispatchEvent(ev);
    });
    expect(speaker.querySelector(".notes")?.textContent).toBe("Thank the team.");
    act(() => (speaker.querySelector(".next") as HTMLElement).click());
    await flush(30);
    expect(d.last("present")?.index).toBe(1);
    d.click("Next slide");
    await flush(30);
    expect([...speaker.querySelectorAll(".notes p")].map((p) => p.textContent)).toEqual([
      "Down 12%.",
      "Say why.",
    ]);
    expect(speaker.textContent).toContain("This is the last slide.");
  });

  it("goes on when opening the window ends full screen, and stops when the presenter does", async () => {
    fakeApi();
    vi.spyOn(window, "open").mockReturnValue(null);
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const d = await mountApp(deck);
    d.fromPage(SLIDES);
    d.click("Present");
    const lost = () => act(() => void document.dispatchEvent(new Event("fullscreenchange")));
    const on = () => d.root.querySelector(".awiki-shell")?.classList.contains("presenting");
    d.key("s");
    lost();
    expect(on()).toBe(true);
    now += 10_000;
    lost();
    expect(on()).toBe(false);
    vi.restoreAllMocks();
  });

  it("belongs to the version it was opened from", async () => {
    fakeApi();
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const d = await mountApp(deck);
    d.fromPage(SLIDES);
    d.click("Present");
    d.key("s");
    expect(open.mock.calls[0]?.[0]).toBe(`/p/${PAGE}@4?speaker#slide-1`);
    open.mockRestore();
  });
});
