// @vitest-environment happy-dom
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it } from "vitest";
import { Account, tabFromHash } from "../src/account/Account.js";
import { describeAgent } from "../src/account/api.js";
import { codeFromHash, Invite, suggestHandle } from "../src/account/Invite.js";
import { parseAccountInput } from "../src/account/input.js";
import { Avatar, avatarColor, initial, safeAvatarUrl } from "../src/home/Avatar.js";

const ME = {
  id: "usr_aaaaaaaaaaaa",
  handle: "alice",
  display_name: "Alice",
  role: "admin" as const,
  avatar_url: null,
};
const CODE = "A".repeat(43);

describe("account helpers", () => {
  it("parses the embedded input for both pages", () => {
    expect(parseAccountInput({ mode: "account", me: ME, admin: true })).toEqual({
      mode: "account",
      me: ME,
      admin: true,
    });
    // admin only for admins
    expect(
      parseAccountInput({ mode: "account", me: { ...ME, role: "member" }, admin: true }),
    ).toMatchObject({ admin: false });
    expect(parseAccountInput({ mode: "invite", signed_in: true })).toEqual({
      mode: "invite",
      signed_in: true,
    });
    expect(parseAccountInput({ mode: "account", me: { ...ME, handle: "" } })).toBeNull();
    expect(parseAccountInput({ mode: "other" })).toBeNull();
  });

  it("picks the tab from the hash, hiding admin tabs from others", () => {
    expect(tabFromHash("#tokens", false)).toBe("tokens");
    expect(tabFromHash("#invites", false)).toBe("profile");
    expect(tabFromHash("#invites", true)).toBe("invites");
    expect(tabFromHash("#nope", true)).toBe("profile");
  });

  it("names browsers from their User-Agent", () => {
    expect(
      describeAgent(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
      ),
    ).toBe("Chrome on macOS");
    expect(
      describeAgent("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) Version/18.0 Mobile Safari/604.1"),
    ).toBe("Safari on iOS");
    expect(
      describeAgent("Mozilla/5.0 (Windows NT 10.0; rv:133.0) Gecko/20100101 Firefox/133.0"),
    ).toBe("Firefox on Windows");
    expect(describeAgent(null)).toBe("Unknown browser");
  });

  it("reads invite codes and suggests handles", () => {
    expect(codeFromHash(`#${CODE}`)).toBe(CODE);
    expect(codeFromHash("#short")).toBeNull();
    expect(suggestHandle("Jordan Lee")).toBe("jordan-lee");
    expect(suggestHandle("  Zoë!! ")).toBe("zoe");
    expect(suggestHandle("李雷")).toBe("");
  });

  it("only uses our own avatar URLs and draws initials otherwise", () => {
    expect(safeAvatarUrl("/api/v1/users/usr_aaaaaaaaaaaa/avatar?v=0123abcd")).toBe(
      "/api/v1/users/usr_aaaaaaaaaaaa/avatar?v=0123abcd",
    );
    expect(safeAvatarUrl("https://evil.example/x.png")).toBeNull();
    expect(safeAvatarUrl("javascript:alert(1)")).toBeNull();
    expect(initial(" alice")).toBe("A");
    expect(avatarColor("alice")).toBe(avatarColor("alice"));
    const root = document.createElement("div");
    render(h(Avatar, { name: "Bo", handle: "bo", url: "https://evil.example/x.png" }), root);
    expect(root.querySelector("img")).toBeNull();
    expect(root.textContent).toBe("B");
  });
});

describe("account pages", () => {
  const realFetch = globalThis.fetch;
  const roots: HTMLElement[] = [];
  let calls: { method: string; url: string; body: unknown }[] = [];
  afterEach(() => {
    globalThis.fetch = realFetch;
    for (const r of roots.splice(0)) {
      render(null, r);
      r.remove();
    }
    calls = [];
    location.hash = "";
  });

  function fake(routes: Record<string, (body: unknown) => [number, unknown]>) {
    globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? "GET";
      const body = typeof init.body === "string" ? JSON.parse(init.body) : init.body;
      calls.push({ method, url, body });
      const path = url.replace(/\?.*$/, "");
      const handler = routes[`${method} ${path}`];
      const [status, data] = handler
        ? handler(body)
        : [404, { error: { code: "not_found", message: "no" } }];
      return new Response(status === 204 ? null : JSON.stringify(data), { status });
    }) as typeof fetch;
  }
  const flush = () =>
    act(async () => {
      for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 0));
    });
  async function mount(node: Parameters<typeof render>[0]) {
    const root = document.createElement("div");
    document.body.appendChild(root);
    roots.push(root);
    act(() => render(node, root));
    await flush();
    return root;
  }
  const input = (root: HTMLElement, label: string) =>
    [...root.querySelectorAll("label")]
      .find((l) => l.textContent?.startsWith(label))
      ?.querySelector("input") as HTMLInputElement;
  const type = (el: HTMLInputElement, v: string) =>
    act(() => {
      el.value = v;
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
  const click = (root: HTMLElement, text: string) =>
    act(() => {
      (
        [...root.querySelectorAll("button")].find(
          (b) => b.textContent === text,
        ) as HTMLButtonElement
      ).click();
    });

  it("saves the display name and changes the password", async () => {
    fake({
      "PATCH /api/v1/me/profile": (b) => [
        200,
        { user: { ...ME, display_name: (b as { display_name: string }).display_name } },
      ],
      "PUT /api/v1/me/password": (b) =>
        (b as { current_password: string }).current_password === "old password!"
          ? [204, null]
          : [
              400,
              { error: { code: "invalid_argument", message: "The current password is wrong." } },
            ],
    });
    const root = await mount(h(Account, { me: ME, admin: true, origin: "http://w" }));
    expect(root.querySelector("h1")?.textContent).toBe("Profile");
    type(input(root, "Display name"), "Alice Chen");
    await act(async () => {
      (root.querySelector("form") as HTMLFormElement).dispatchEvent(
        new Event("submit", { cancelable: true }),
      );
    });
    await flush();
    expect(calls.at(-1)).toMatchObject({ method: "PATCH", body: { display_name: "Alice Chen" } });
    expect(root.textContent).toContain("Saved.");
    expect(root.querySelector(".who-name")?.textContent).toBe("Alice Chen");

    type(input(root, "Current password"), "wrong");
    type(input(root, "New password"), "a long new password");
    click(root, "Change password");
    await flush();
    expect(root.textContent).toContain("The current password is wrong.");
    type(input(root, "Current password"), "old password!");
    click(root, "Change password");
    await flush();
    expect(root.textContent).toContain("Password changed.");
  });

  it("lists active tokens and browsers, and revokes", async () => {
    const tokens = [
      {
        id: "tk_aaaaaaaaaaaa",
        name: "laptop",
        scopes: ["read", "write"],
        space: null,
        created_at: 1,
        expires_at: null,
        last_used_at: null,
        revoked_at: null,
      },
      {
        id: "tk_bbbbbbbbbbbb",
        name: "old",
        scopes: ["read"],
        space: null,
        created_at: 1,
        expires_at: null,
        last_used_at: null,
        revoked_at: 5,
      },
    ];
    fake({
      "GET /api/v1/tokens": () => [200, { items: tokens, next_cursor: null }],
      "DELETE /api/v1/tokens/tk_aaaaaaaaaaaa": () => {
        tokens[0] = { ...(tokens[0] as (typeof tokens)[number]), revoked_at: 9 };
        return [204, null];
      },
      "GET /api/v1/me/sessions": () => [
        200,
        {
          items: [
            {
              id: "ses_aaaaaaaaaaaa",
              user_agent: "Mozilla/5.0 (Macintosh) Chrome/1 Safari/1",
              created_at: 1,
              last_seen_at: Date.now(),
              expires_at: 9e15,
              current: true,
            },
            {
              id: "ses_bbbbbbbbbbbb",
              user_agent: null,
              created_at: 1,
              last_seen_at: null,
              expires_at: 9e15,
              current: false,
            },
          ],
          next_cursor: null,
        },
      ],
      "DELETE /api/v1/me/sessions": () => [200, { ended: 1 }],
    });
    location.hash = "#tokens";
    const root = await mount(h(Account, { me: ME, admin: false, origin: "http://w" }));
    expect(root.querySelectorAll("tbody tr")).toHaveLength(1);
    expect(root.textContent).toContain("awiki login http://w");
    expect(root.textContent).not.toContain("Invite people");
    click(root, "Revoke");
    await flush();
    expect(root.textContent).toContain("No agents are signed in.");

    act(() => {
      location.hash = "#browsers";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    await flush();
    expect(root.textContent).toContain("Chrome on macOS");
    expect(root.textContent).toContain("This browser");
    click(root, "Sign out all other browsers");
    await flush();
    expect(root.textContent).toContain("Signed out 1 other browser.");
  });

  it("creates an invite and shows the link once", async () => {
    const items: unknown[] = [];
    fake({
      "GET /api/v1/invites": () => [200, { items, next_cursor: null }],
      "POST /api/v1/invites": (b) => {
        const inv = {
          id: "inv_aaaaaaaaaaaa",
          role: (b as { role: string }).role,
          note: "Jordan",
          created_by: { handle: "alice", display_name: "Alice" },
          created_at: 1,
          expires_at: Date.now() + 1e9,
          used_by: null,
          state: "open",
        };
        items.push(inv);
        return [201, { invite: inv, code: CODE, url: `http://w/invite#${CODE}` }];
      },
    });
    location.hash = "#invites";
    const root = await mount(h(Account, { me: ME, admin: true, origin: "http://w" }));
    expect(root.textContent).toContain("No invites yet.");
    type(input(root, "Note"), "Jordan");
    await act(async () => {
      (root.querySelector(".invite-form") as HTMLFormElement).dispatchEvent(
        new Event("submit", { cancelable: true }),
      );
    });
    await flush();
    expect(calls.find((c) => c.method === "POST")?.body).toEqual({
      role: "member",
      expires_in_days: 7,
      note: "Jordan",
    });
    expect((root.querySelector(".new-link input") as HTMLInputElement).value).toBe(
      `http://w/invite#${CODE}`,
    );
    expect(root.querySelector(".state-open")?.textContent).toBe("Waiting");
  });

  it("joins with an invite: checks the code, suggests a handle, reports a taken one", async () => {
    let attempts = 0;
    fake({
      "POST /api/v1/invites/check": () => [
        200,
        { role: "member", invited_by: { handle: "alice", display_name: "Alice" }, expires_at: 1 },
      ],
      "POST /api/v1/invites/accept": () =>
        ++attempts === 1
          ? [
              409,
              {
                error: { code: "conflict", message: "taken", details: { reason: "handle_taken" } },
              },
            ]
          : [201, { user: { handle: "jordan-lee-2" } }],
    });
    location.hash = `#${CODE}`;
    const root = await mount(h(Invite, { signedIn: false }));
    expect(location.hash).toBe(""); // the code leaves the address bar
    expect(root.textContent).toContain("Alice (@alice) invited you as a member");
    type(input(root, "Your name"), "Jordan Lee");
    expect(input(root, "Handle").value).toBe("jordan-lee");
    type(input(root, "Password"), "short");
    await act(async () => {
      (root.querySelector("form") as HTMLFormElement).dispatchEvent(
        new Event("submit", { cancelable: true }),
      );
    });
    expect(root.textContent).toContain("Use at least 12 characters.");
    expect(calls.filter((c) => c.url.endsWith("/accept"))).toHaveLength(0);
    type(input(root, "Password"), "a long enough password");
    await act(async () => {
      (root.querySelector("form") as HTMLFormElement).dispatchEvent(
        new Event("submit", { cancelable: true }),
      );
    });
    await flush();
    expect(root.textContent).toContain("@jordan-lee is taken.");
    expect(calls.find((c) => c.url.endsWith("/accept"))?.body).toEqual({
      code: CODE,
      handle: "jordan-lee",
      display_name: "Jordan Lee",
      password: "a long enough password",
    });
  });

  it("says when an invite link is dead", async () => {
    fake({
      "POST /api/v1/invites/check": () => [404, { error: { code: "not_found", message: "x" } }],
    });
    location.hash = `#${CODE}`;
    const root = await mount(h(Invite, { signedIn: false }));
    expect(root.textContent).toContain("doesn't work any more");
    location.hash = "";
    const bare = await mount(h(Invite, { signedIn: false }));
    expect(bare.textContent).toContain("incomplete");
  });
});
