// @vitest-environment happy-dom
import { act } from "preact/test-utils";
import { describe, expect, it, vi } from "vitest";
import type { ShellInput } from "../src/input.js";
import { sizeLabel, usedIn } from "../src/shell/More.js";
import { fakeApi, flush, input, mountApp, PAGE, write } from "./frame.js";

const asset = (id: string, name: string | null, versions: number[]) => ({
  id,
  filename: name,
  mime: "image/png",
  size: 2048,
  use: { live: versions.includes(4), versions },
});

describe("files of a page (§14.1)", () => {
  it("says where a file is used", () => {
    const use = (v: number[]) => usedIn(asset("ast_1", "a.png", v));
    expect(use([])).toBe("not used");
    expect(use([5])).toBe("used in v5");
    expect(use([3, 1])).toBe("used in v1, v3");
    expect(use([4, 2, 1, 3])).toBe("used in v1 to v4");
    expect(use([1, 3, 5, 7, 9])).toBe("used in 5 versions, last in v9");
    expect(sizeLabel(100)).toBe("1 KB");
    expect(sizeLabel(3.5 * 1024 * 1024)).toBe("3.5 MB");
  });

  it("lists names as text, and deletes only unused files, after a second click", async () => {
    const items = [
      asset("ast_7f3k2m9qx0ab", "<b>chart</b>.png", [4]),
      asset("ast_8g4m3n0ry1bc", "old.png", []),
    ];
    const calls = fakeApi((c) =>
      c.method === "DELETE"
        ? { status: 204 }
        : c.path.includes("/assets")
          ? { body: { items, next_cursor: null } }
          : undefined,
    );
    const p = await mountApp();
    p.click("More");
    p.click("Files");
    await flush();
    const list = p.root.querySelector(".files li b") as HTMLElement;
    expect(list.textContent).toBe("<b>chart</b>.png");
    expect(() => p.button("Delete <b>chart</b>.png")).toThrow();
    expect(p.button("Download old.png").getAttribute("href")).toBe(
      "/api/v1/assets/ast_8g4m3n0ry1bc/content",
    );
    p.click("Delete old.png");
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    p.click("Delete");
    await flush();
    expect(calls.at(-1)).toMatchObject({ method: "DELETE", path: "/assets/ast_8g4m3n0ry1bc" });
    expect(p.root.querySelectorAll(".files li")).toHaveLength(1);
  });

  it("has no way to delete for readers", async () => {
    fakeApi((c) =>
      c.path.includes("/assets")
        ? { body: { items: [asset("ast_8g4m3n0ry1bc", "old.png", [])], next_cursor: null } }
        : undefined,
    );
    const p = await mountApp({ ...input, viewer: { ...input.viewer, can_edit: false } });
    p.click("More");
    p.click("Files");
    await flush();
    expect(() => p.button("Delete old.png")).toThrow();
    expect(p.root.textContent).not.toContain("awiki asset put");
  });
});

describe("save as PDF (§14.5)", () => {
  const pdf = (i: ShellInput, answer: () => { status?: number; body: unknown }) => {
    const calls = fakeApi((c) => (c.path.endsWith("/pdf") ? answer() : undefined));
    return mountApp(i).then((p) => {
      p.click("More");
      p.click("Save as PDF");
      return { ...p, calls };
    });
  };

  it("asks for the paper picked and offers the file", async () => {
    const p = await pdf(input, () => ({
      body: { state: "ready", size: 4096, url: `/api/v1/pages/${PAGE}/pdf?version=4` },
    }));
    p.click("Letter");
    p.click("Landscape");
    p.click("Make PDF");
    await flush();
    expect(p.calls.at(-1)?.body).toEqual({
      version: input.version.id,
      paper: "letter",
      landscape: true,
    });
    expect(p.button("Download").getAttribute("href")).toBe(`/api/v1/pages/${PAGE}/pdf?version=4`);
  });

  it("gives decks one slide on each page", async () => {
    const p = await pdf({ ...input, version: { ...input.version, kind: "slides" } }, () => ({
      body: { state: "failed", size: null, url: null },
    }));
    expect(() => p.button("Letter")).toThrow();
    p.click("Make PDF");
    await flush();
    expect(p.calls.at(-1)?.body).toEqual({ version: input.version.id });
    expect(p.root.querySelector("[role=dialog]")?.textContent).toContain("took too long");
  });

  it("offers the browser's own print where the server can't", async () => {
    const p = await pdf(input, () => ({
      status: 503,
      body: { error: { code: "unavailable", message: "No Chromium." } },
    }));
    p.click("Make PDF");
    await flush();
    p.click("Print from this browser");
    expect(p.last("print")).toEqual({ awiki: 1, type: "print" });
  });
});

describe("a web app that doesn't start (§14.4)", () => {
  const app: ShellInput = { ...input, version: { ...input.version, kind: "app" } };

  it("waits for it, and gets out of the way once it shows", async () => {
    fakeApi();
    const p = await mountApp(app);
    expect(p.root.querySelector(".awiki-app-state")?.textContent).toBe("Loading the app…");
    p.fromPage({ type: "shown" });
    expect(p.root.querySelector(".awiki-app-state")).toBeNull();
  });

  it("shows the error as text and hands it to the author's agent", async () => {
    const calls = fakeApi((c) =>
      c.method === "POST" ? { status: 201, body: { id: "cm_6f0h3v8w1y5z" } } : undefined,
    );
    const p = await mountApp(app);
    p.fromPage({ type: "broken", what: "error", text: "app.js: <b>x</b> is not defined" });
    const box = p.root.querySelector(".awiki-app-state") as HTMLElement;
    expect(box.textContent).toContain("app.js: <b>x</b> is not defined");
    expect(p.button("Open v3 instead").getAttribute("href")).toBe(`/p/${PAGE}@3`);
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    p.click("Tell the author's agent");
    await flush();
    expect(calls.filter((c) => c.method === "POST").map((c) => c.path)).toEqual([
      `/pages/${PAGE}/comments`,
      "/comments/cm_6f0h3v8w1y5z/handoffs",
    ]);
  });

  it("covers nothing on other pages", async () => {
    fakeApi();
    const p = await mountApp();
    p.fromPage({ type: "broken", what: "error", text: "x" });
    expect(p.root.querySelector(".awiki-app-state")).toBeNull();
  });
});

describe("commenting on a part of the page (§11.1)", () => {
  const anchor = { type: "element", css: "tr#us", tag: "tr", text: "US 90 ms", heading: "Latency" };

  it("writes nothing until the person posts", async () => {
    const calls = fakeApi((c) =>
      c.method === "POST" ? { status: 201, body: { id: "cm_6f0h3v8w1y5z" } } : undefined,
    );
    const p = await mountApp();
    // Nobody asked for it: the page can't open a draft (D11).
    p.fromPage({ type: "picked", part: { anchor, wider: true, narrower: false } });
    expect(p.root.querySelector(".awiki-draft")).toBeNull();
    act(() => (p.root.querySelector(".awiki-comments-toggle") as HTMLElement).click());
    p.click("Comment on a part of the page");
    expect(p.last("pick")).toEqual({ awiki: 1, type: "pick", on: true });
    p.fromPage({ type: "picked", part: { anchor, wider: true, narrower: false } });
    expect(p.root.querySelector(".awiki-draft .awiki-part")?.textContent).toBe(
      "Table row under “Latency”",
    );
    p.click("Wider");
    expect(p.last("pick-step")).toEqual({ awiki: 1, type: "pick-step", to: "wider" });
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    await write(p.root, "Wrong region?");
    expect(calls.find((c) => c.method === "POST")?.body).toEqual({
      body: "Wrong region?",
      version: "4",
      anchor,
    });
    expect(p.last("pick")?.on).toBe(false);
    expect(p.root.querySelector(".awiki-pick-hint")).toBeNull();
  });

  it("shows the part in a sheet first on phones", async () => {
    vi.stubGlobal("matchMedia", (q: string) => ({ matches: q.includes("720px") }));
    fakeApi();
    const p = await mountApp();
    act(() => (p.root.querySelector(".awiki-comments-toggle") as HTMLElement).click());
    p.click("Comment on a part of the page");
    // The panel would cover the page.
    expect(p.root.querySelector(".awiki-comments")).toBeNull();
    p.fromPage({ type: "picked", part: { anchor, wider: true, narrower: false } });
    expect(p.root.querySelector(".awiki-draft")).toBeNull();
    const sheet = p.root.querySelector(".awiki-pick-sheet") as HTMLElement;
    expect(sheet.textContent).toContain("Table row");
    act(() => (sheet.querySelector(".primary") as HTMLElement).click());
    expect(p.root.querySelector(".awiki-draft .awiki-part")?.textContent).toContain("Table row");
    expect(p.root.querySelector(".awiki-pick-sheet")).toBeNull();
    vi.unstubAllGlobals();
  });

  it("stops on Escape, pressed here or in the page", async () => {
    fakeApi();
    const p = await mountApp();
    act(() => (p.root.querySelector(".awiki-comments-toggle") as HTMLElement).click());
    for (const stop of [() => p.key("Escape"), () => p.fromPage({ type: "key", key: "Escape" })]) {
      p.click("Comment on a part of the page");
      expect(p.root.querySelector(".awiki-pick-hint")).not.toBeNull();
      stop();
      expect(p.root.querySelector(".awiki-pick-hint")).toBeNull();
    }
  });

  it("shows the marked area only of pictures kept in this wiki", async () => {
    fakeApi();
    const p = await mountApp();
    act(() => (p.root.querySelector(".awiki-comments-toggle") as HTMLElement).click());
    p.click("Comment on a part of the page");
    const pick = (src: string) =>
      p.fromPage({
        type: "picked",
        part: {
          anchor: { type: "image", src, rect: { x: 0.1, y: 0.1, w: 0.5, h: 0.5 } },
          wider: false,
          narrower: false,
        },
      });
    pick("https://tracker.example/pixel.png");
    expect(p.root.querySelector(".awiki-draft img")).toBeNull();
    pick("/assets/ast_7f3k2m9qx0ab");
    expect(p.root.querySelector(".awiki-draft img")?.getAttribute("src")).toBe(
      "/api/v1/assets/ast_7f3k2m9qx0ab/content",
    );
  });
});
