// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { showsSomething, watchHealth } from "../src/bridge/health.js";

beforeEach(() => {
  document.body.innerHTML = '<div id="root"></div>';
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = "";
});

describe("whether a page shows something (§14.4)", () => {
  it("is quiet about an empty page that didn't fail", () => {
    const post = vi.fn();
    watchHealth(window, post);
    vi.advanceTimersByTime(5000);
    expect(post).not.toHaveBeenCalled();
    expect(showsSomething(document)).toBe(false);
  });

  it("names the error or the file once, if nothing shows", () => {
    const post = vi.fn();
    watchHealth(window, post);
    const s = document.createElement("script");
    Object.defineProperty(s, "src", { value: "https://c.example/c/pass.x/assets/map.js" });
    document.body.append(s);
    s.dispatchEvent(new Event("error"));
    window.dispatchEvent(new ErrorEvent("error", { message: "second" }));
    vi.advanceTimersByTime(2000);
    expect(post.mock.calls).toEqual([[{ type: "broken", what: "file", text: "assets/map.js" }]]);
  });

  it("puts a browser's muted error in words", () => {
    const post = vi.fn();
    watchHealth(window, post);
    window.dispatchEvent(new ErrorEvent("error", { message: "Script error." }));
    vi.advanceTimersByTime(2000);
    expect(post.mock.calls[0]?.[0].text).toBe(
      "A script stopped with an error. The browser's console says which.",
    );
  });

  it("takes an error back when the page shows after all, and says nothing later", async () => {
    vi.useRealTimers();
    const post = vi.fn();
    watchHealth(window, post);
    window.dispatchEvent(new ErrorEvent("error", { message: "oops" }));
    (document.getElementById("root") as HTMLElement).textContent = "Hello";
    await new Promise((r) => setTimeout(r, 20));
    expect(post.mock.calls).toEqual([[{ type: "shown" }]]);
    window.dispatchEvent(new ErrorEvent("error", { message: "later" }));
    await new Promise((r) => setTimeout(r, 1600));
    expect(post).toHaveBeenCalledTimes(1);
  });
});
