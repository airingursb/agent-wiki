// @vitest-environment happy-dom
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it } from "vitest";
import { Links, linkText } from "../src/shell/Links.js";

const root = document.createElement("div");
document.body.append(root);
afterEach(() => act(() => render(null, root)));
const show = (links: { rel: string; url: string }[]) =>
  act(() => render(h(Links, { links }), root));
const issue = { rel: "issue", url: "https://github.com/acme/app/issues/12" };

describe("Links", () => {
  it("shows one link directly, opening apart from the reader", () => {
    show([issue]);
    const a = root.querySelector("a") as HTMLAnchorElement;
    expect(a.textContent).toBe("issuegithub.com");
    expect(a.getAttribute("rel")).toContain("noopener");
    expect(a.target).toBe("_blank");
  });

  it("puts several in a list that Escape closes", () => {
    show([issue, { rel: "pr", url: "https://x.example/" }]);
    const button = root.querySelector("button") as HTMLButtonElement;
    act(() => button.click());
    expect([...root.querySelectorAll("li")].map((l) => l.textContent)).toEqual([
      "issuegithub.com/acme/app/issues/12",
      "prx.example",
    ]);
    act(() => {
      button.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(root.querySelector("li")).toBeNull();
  });

  it("shows nothing without links, and shortens long addresses", () => {
    show([]);
    expect(root.textContent).toBe("");
    expect(linkText(`https://x.example/${"a".repeat(200)}/end`)).toMatch(
      /^x\.example\/a+…a+\/end$/,
    );
  });
});
