// @vitest-environment happy-dom
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseAccountInput } from "../src/account/input.js";
import { PENDING_SHARE_KEY, Shared, secretFromHash } from "../src/account/Shared.js";
import { Share } from "../src/shell/Share.js";

/** Share links and access requests in the browser (#135, D38). */
const SECRET = "s".repeat(43);
const PAGE = "pg_7f3k2m9qx0ab";

type Reply = [status: number, body?: unknown];
type Call = { method: string; path: string; body: unknown };
let calls: Call[] = [];
let root: HTMLElement;
const realFetch = globalThis.fetch;

/** Answers by `METHOD path` (no query); anything else is an empty list. */
function fake(routes: Record<string, (body: Record<string, unknown>) => Reply>) {
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const path = url.replace(/^\/api\/v1/, "");
    const body = init.body ? JSON.parse(init.body as string) : undefined;
    calls.push({ method: init.method ?? "GET", path, body });
    const route = routes[`${init.method} ${path.replace(/\?.*/, "")}`];
    const [status, data] = route?.(body) ?? [200, { items: [], next_cursor: null }];
    return new Response(status === 204 ? null : JSON.stringify(data), { status });
  }) as typeof fetch;
}
const flush = () => act(async () => new Promise<void>((r) => setTimeout(r, 0)));
const error = (code: string, message = code) => ({ error: { code, message, hint: null } });
const button = (name: string) => {
  const b = [...root.querySelectorAll("button")].find(
    (x) => (x.getAttribute("aria-label") ?? x.textContent) === name,
  );
  if (!b) throw new Error(`no button ${name}`);
  return b;
};
const click = async (name: string) => {
  act(() => button(name).click());
  await flush();
};
const choose = (label: string, value: string) =>
  act(() => {
    const s = root.querySelector(`select[aria-label="${label}"]`) as HTMLSelectElement;
    s.value = value;
    s.dispatchEvent(new Event("change", { bubbles: true }));
  });

beforeEach(() => {
  root = document.createElement("div");
  document.body.append(root);
});
afterEach(() => {
  act(() => render(null, root));
  root.remove();
  globalThis.fetch = realFetch;
  calls = [];
  sessionStorage.clear();
  history.replaceState(null, "", "/");
});

describe("opening a share link", () => {
  const me = { handle: "jordan", display_name: "Jordan" };
  let went: string[] = [];
  const open = async (who: typeof me | null, hash = `#${SECRET}`) => {
    went = [];
    history.replaceState(null, "", `/share${hash}`);
    act(() => render(h(Shared, { me: who, go: (u: string) => went.push(u) }), root));
    await flush();
  };

  it("reads its input and the secret", () => {
    expect(parseAccountInput({ mode: "share", me })).toEqual({ mode: "share", me });
    expect(parseAccountInput({ mode: "share", me: null })).toEqual({ mode: "share", me: null });
    expect(secretFromHash(`#${SECRET}`)).toBe(SECRET);
    expect(secretFromHash("#short")).toBeNull();
  });

  it("redeems on a click, not on load, and goes to the page", async () => {
    fake({
      "POST /share-links/redeem": () => [
        200,
        { page: { id: PAGE, address: "awiki://a/b" }, scope: "read", granted: true },
      ],
    });
    await open(me);
    expect(location.hash).toBe("");
    expect(root.textContent).toContain("Jordan (@jordan)");
    expect(calls).toEqual([]);
    await click("Open the page");
    expect(calls).toEqual([
      { method: "POST", path: "/share-links/redeem", body: { secret: SECRET } },
    ]);
    expect(went).toEqual([`/p/${PAGE}`]);
  });

  it("keeps the secret in the tab while the visitor signs in, then drops it", async () => {
    await open(null);
    expect(location.hash).toBe("");
    expect(root.querySelector("main a")?.getAttribute("href")).toBe("/login?next=/share");
    expect(sessionStorage.getItem(PENDING_SHARE_KEY)).toBe(SECRET);
    act(() => render(null, root));
    await open(me, "");
    expect(root.textContent).toContain("Open the page");
    expect(sessionStorage.getItem(PENDING_SHARE_KEY)).toBeNull();
  });

  it("explains dead and incomplete links, and signs in again after the session ended", async () => {
    await open(me, "#short");
    expect(root.querySelector("[role=alert]")?.textContent).toBe("This share link is incomplete.");
    act(() => render(null, root));

    let answer: Reply = [429, error("rate_limited", "Too many attempts.")];
    fake({ "POST /share-links/redeem": () => answer });
    await open(me);
    await click("Open the page");
    expect(root.querySelector("[role=alert]")?.textContent).toBe("Too many attempts.");
    answer = [401, error("unauthenticated")];
    await click("Open the page");
    expect(went).toEqual(["/login?next=/share"]);
    expect(sessionStorage.getItem(PENDING_SHARE_KEY)).toBe(SECRET);
    answer = [404, error("not_found")];
    await click("Open the page");
    expect(root.querySelector("[role=alert]")?.textContent).toMatch(
      /^This share link doesn't work/,
    );
    expect(root.querySelector("button")).toBeNull();
  });
});

describe("the share menu", () => {
  const request = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    page: { id: PAGE, address: "awiki://a/b" },
    requester: { handle: "bob", display_name: "Bob" },
    scope: "read",
    message: "<b>please</b>",
    state: "pending",
    created_at: Date.now(),
    ...over,
  });
  const link = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    scope: "read",
    max_uses: 1,
    uses: 0,
    note: null,
    created_by: { handle: "alice", display_name: "Alice" },
    expires_at: Date.now() + 86_400_000,
    state: "active",
    ...over,
  });
  const menu = async (requests: number, hash = "#share") => {
    history.replaceState(null, "", `/p/${PAGE}${hash}`);
    const share = {
      link_edit: false,
      requests,
      owner: { handle: "alice", display_name: "Alice" },
    };
    act(() => render(h(Share, { pageId: PAGE, visibility: "private", share }), root));
    await flush();
  };

  it("counts waiting requests on the badge and opens from the notification's link", async () => {
    fake({});
    await menu(2, "");
    expect(root.querySelector(".awiki-share-badge")?.textContent).toBe("Private2 requests");
    expect(root.querySelector("[role=dialog]")).toBeNull();
    act(() => {
      history.replaceState(null, "", `/p/${PAGE}#share`);
      window.dispatchEvent(new Event("hashchange"));
    });
    await flush();
    expect(root.querySelector("[role=dialog]")).not.toBeNull();
    await click("Close");
    expect(location.hash).toBe("");
  });

  it("approves with another scope, and rejects", async () => {
    const grants: unknown[] = [];
    fake({
      "GET /access-requests": () => [
        200,
        {
          items: [
            request("ar_1"),
            request("ar_2", { requester: { handle: "eve", display_name: "Eve" } }),
          ],
          next_cursor: null,
        },
      ],
      [`GET /pages/${PAGE}/grants`]: () => [200, { items: grants, next_cursor: null }],
      "POST /access-requests/ar_1/approve": () => {
        grants.push({ user: { handle: "bob", display_name: "Bob" }, scope: "edit" });
        return [200, {}];
      },
      "POST /access-requests/ar_2/reject": () => [200, {}],
    });
    await menu(2);
    expect(calls.map((c) => c.path)).toContain(`/access-requests?page=${PAGE}&limit=100`);
    const section = root.querySelector(".awiki-share-requests") as HTMLElement;
    // The requester's words are text, never markup.
    expect(section.querySelector(".message")?.textContent).toBe("<b>please</b>");
    expect(section.querySelector("b")).toBeNull();
    choose("Access to give @bob", "edit");
    await click("Approve @bob");
    await flush();
    expect(calls).toContainEqual({
      method: "POST",
      path: "/access-requests/ar_1/approve",
      body: { scope: "edit" },
    });
    expect(root.querySelector(".awiki-share-people")?.textContent).toContain("@bob");
    expect(root.querySelector(".awiki-share-waiting")?.textContent).toBe("1 request");
    await click("Reject @eve");
    expect(root.querySelector(".awiki-share-requests")).toBeNull();
    expect(root.querySelector(".awiki-share-waiting")).toBeNull();
  });

  it("says when someone else decided first", async () => {
    let items = [request("ar_1")];
    fake({
      "GET /access-requests": () => [200, { items, next_cursor: null }],
      "POST /access-requests/ar_1/approve": () => {
        items = [];
        return [409, error("conflict")];
      },
    });
    await menu(1);
    await click("Approve @bob");
    expect(root.querySelector("[role=alert]")?.textContent).toBe(
      "Someone already decided this request.",
    );
    expect(root.querySelector(".awiki-share-requests")).toBeNull();
  });

  it("makes a share link, shows it once, lists the live ones and revokes", async () => {
    const url = `http://w/share#${SECRET}`;
    fake({
      [`GET /pages/${PAGE}/share-links`]: () => [
        200,
        {
          items: [
            link("sl_1", { note: "Contractor", scope: "edit", max_uses: 5, uses: 2 }),
            link("sl_2", { note: "Old one", state: "expired" }),
          ],
          next_cursor: null,
        },
      ],
      [`POST /pages/${PAGE}/share-links`]: (b) => [
        201,
        { share_link: link("sl_3", { ...b, note: b.note }), secret: SECRET, url },
      ],
      "DELETE /share-links/sl_1": () => [204],
    });
    await menu(0);
    const section = root.querySelector(".awiki-share-links") as HTMLElement;
    expect(section.textContent).toContain("Contractor");
    expect(section.textContent).toContain("Can edit · 2 of 5 used");
    expect(section.textContent).not.toContain("Old one");

    await click("New link");
    choose("How many people can use it", "25");
    choose("How long it works", "30");
    expect(section.querySelector("form code")?.textContent).toBe(
      `awiki share-link ${PAGE} --scope read --max-uses 25 --expires-in 30d`,
    );
    const note = section.querySelector("form input") as HTMLInputElement;
    act(() => {
      note.value = " Partners ";
      note.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      section
        .querySelector("form")
        ?.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    });
    await flush();
    expect(calls).toContainEqual({
      method: "POST",
      path: `/pages/${PAGE}/share-links`,
      body: { scope: "read", max_uses: 25, expires_in_days: 30, note: "Partners" },
    });
    expect((section.querySelector(".made input") as HTMLInputElement).value).toBe(url);
    expect(section.textContent).toContain("Partners");

    await click("Revoke Contractor");
    expect(section.textContent).not.toContain("Contractor");
    expect((section.querySelector(".made input") as HTMLInputElement).value).toBe(url);
  });
});
