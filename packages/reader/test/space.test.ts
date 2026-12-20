// @vitest-environment happy-dom
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it } from "vitest";
import { safeAvatarUrl } from "../src/home/Avatar.js";
import { NewSpace, SpaceIcon, suggestName } from "../src/home/Spaces.js";
import { parseSpaceInput, type SpaceInput } from "../src/space/input.js";
import { SpaceSettings, tabFromHash } from "../src/space/SpaceSettings.js";

const ME = {
  id: "usr_aaaaaaaaaaaa",
  handle: "alice",
  display_name: "Alice",
  role: "member" as const,
  avatar_url: null,
};
const SPACE = {
  name: "eng",
  title: "Engineering",
  kind: "team" as const,
  owner: { handle: "alice", display_name: "Alice" },
  default_visibility: "private" as const,
  my_role: "admin" as const,
  avatar_url: null,
};
const INPUT: SpaceInput = { me: ME, space: SPACE, can_manage: true };
const member = (handle: string, role: string, by = "alice") => ({
  user: { id: `usr_${handle.padEnd(12, "x")}`, handle, display_name: handle.toUpperCase() },
  role,
  added_by: { id: "usr_aaaaaaaaaaaa", handle: by, display_name: by.toUpperCase() },
  added_at: Date.UTC(2026, 11, 2),
});

describe("space helpers", () => {
  it("parses the settings input and rejects malformed spaces", () => {
    expect(parseSpaceInput(INPUT)).toEqual(INPUT);
    expect(parseSpaceInput({ ...INPUT, can_manage: "yes" })).toMatchObject({ can_manage: false });
    expect(parseSpaceInput({ ...INPUT, space: { ...SPACE, kind: "org" } })).toBeNull();
    expect(
      parseSpaceInput({ ...INPUT, space: { ...SPACE, default_visibility: "password" } }),
    ).toBeNull();
    expect(parseSpaceInput({ space: SPACE })).toBeNull();
  });

  it("picks the tab from the hash", () => {
    expect(tabFromHash("#members")).toBe("members");
    expect(tabFromHash("#nope")).toBe("general");
  });

  it("suggests a space name from a title", () => {
    expect(suggestName("Design Team")).toBe("design-team");
    expect(suggestName("  Ops / On-call!! ")).toBe("ops-on-call");
    expect(suggestName("设计")).toBe("");
  });

  it("accepts only our own space and user picture URLs", () => {
    expect(safeAvatarUrl("/api/v1/spaces/eng/avatar?v=0123abcd")).toBe(
      "/api/v1/spaces/eng/avatar?v=0123abcd",
    );
    expect(safeAvatarUrl("/api/v1/spaces/Eng/avatar?v=0123abcd")).toBeNull();
    expect(safeAvatarUrl("/api/v1/spaces/eng/avatar?v=x")).toBeNull();
    const root = document.createElement("div");
    render(h(SpaceIcon, { kind: "team", url: "/api/v1/spaces/eng/avatar?v=ab" }), root);
    expect(root.querySelector("img")?.getAttribute("src")).toBe("/api/v1/spaces/eng/avatar?v=ab");
    render(h(SpaceIcon, { kind: "team", url: "https://evil.example/x.png" }), root);
    expect(root.querySelector("img")).toBeNull();
    expect(root.querySelector("svg")).not.toBeNull();
  });
});

describe("space pages", () => {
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
      const handler = routes[`${method} ${url.replace(/\?.*$/, "")}`];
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
  const field = (root: ParentNode, label: string) =>
    [...root.querySelectorAll("label")]
      .find((l) => l.textContent?.startsWith(label))
      ?.querySelector("input, select") as HTMLInputElement;
  const type = (el: HTMLInputElement, v: string) =>
    act(() => {
      el.value = v;
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
  const button = (root: ParentNode, text: string) =>
    [...root.querySelectorAll("button")].find((b) => b.textContent === text) as HTMLButtonElement;
  const submit = (form: HTMLFormElement | null) =>
    act(async () => {
      form?.dispatchEvent(new Event("submit", { cancelable: true }));
    });

  it("saves the title and default visibility for admins", async () => {
    fake({
      "PATCH /api/v1/spaces/eng": (b) => [200, { ...SPACE, ...(b as object) }],
    });
    const root = await mount(h(SpaceSettings, INPUT));
    expect(root.querySelector("h1")?.textContent).toBe("General");
    expect(root.textContent).toContain("You're an admin of this space.");
    type(field(root, "Title"), "Eng team");
    act(() => {
      (root.querySelector('input[value="internal"]') as HTMLInputElement).click();
    });
    await submit(root.querySelector("form.form"));
    await flush();
    expect(calls.at(-1)).toMatchObject({
      method: "PATCH",
      body: { title: "Eng team", default_visibility: "internal" },
    });
    expect(root.querySelector(".who-name")?.textContent).toBe("Eng team");
    expect(root.textContent).toContain("Saved.");
    expect(root.textContent).toContain("awiki space set eng");
  });

  it("is read-only for members who aren't admins", async () => {
    const root = await mount(
      h(SpaceSettings, { ...INPUT, space: { ...SPACE, my_role: "viewer" }, can_manage: false }),
    );
    expect(root.textContent).toContain("You're a viewer here.");
    expect(field(root, "Title").readOnly).toBe(true);
    expect(button(root, "Save")).toBeUndefined();
    expect(root.querySelector("#awiki-space-pic")).toBeNull();
    expect((root.querySelector("fieldset") as HTMLFieldSetElement).disabled).toBe(true);
  });

  it("points a personal space's picture and title at the account", async () => {
    const root = await mount(
      h(SpaceSettings, {
        ...INPUT,
        space: { ...SPACE, name: "alice", title: "alice", kind: "personal" },
      }),
    );
    expect(root.querySelector('a[href="/account#profile"]')?.textContent).toBe(
      "Change your picture",
    );
    expect(field(root, "Title").readOnly).toBe(true);
    expect(root.textContent).toContain("This is your personal space.");
  });

  it("adds, changes and removes members, and keeps the last admin", async () => {
    let members = [member("alice", "admin", "alice"), member("bob", "viewer")];
    fake({
      "GET /api/v1/spaces/eng/members": () => [200, { items: members, next_cursor: null }],
      "PUT /api/v1/spaces/eng/members/sam": (b) => {
        const m = member("sam", (b as { role: string }).role);
        members = [...members, m];
        return [200, m];
      },
      "PUT /api/v1/spaces/eng/members/bob": (b) => {
        members = members.map((m) =>
          m.user.handle === "bob" ? { ...m, role: (b as { role: string }).role } : m,
        );
        return [200, members[1]];
      },
      "DELETE /api/v1/spaces/eng/members/bob": () => {
        members = members.filter((m) => m.user.handle !== "bob");
        return [204, null];
      },
    });
    location.hash = "#members";
    const root = await mount(h(SpaceSettings, INPUT));
    expect(root.querySelector("h1")?.textContent).toBe("Members");
    const rows = () => [...root.querySelectorAll("tbody tr")];
    expect(rows()).toHaveLength(2);
    // The only admin: no role menu, no remove.
    expect(rows()[0]?.textContent).toContain("Last admin");
    expect(rows()[0]?.querySelector("select")).toBeNull();
    expect(rows()[0]?.textContent).toContain("Created the space");

    type(field(root, "Add someone"), "@sam");
    await submit(root.querySelector("form.member-add"));
    await flush();
    expect(calls.find((c) => c.method === "PUT")).toMatchObject({ body: { role: "editor" } });
    expect(root.textContent).toContain("@sam is now editor.");
    expect(rows()).toHaveLength(3);

    const bobRole = root.querySelector('select[aria-label="Role of @bob"]') as HTMLSelectElement;
    await act(async () => {
      bobRole.value = "admin";
      bobRole.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();
    expect(root.textContent).toContain("@bob is now admin.");
    // Two admins now: alice can be removed or demoted.
    expect(rows()[0]?.textContent).not.toContain("Last admin");

    await act(async () => {
      (rows()[1] as HTMLElement).querySelector("button")?.click();
    });
    await flush();
    expect(calls.at(-2)).toMatchObject({ method: "DELETE" });
    expect(root.textContent).toContain("Removed @bob.");
  });

  it("creates a team space from the sidebar dialog", async () => {
    let created = "";
    fake({
      "POST /api/v1/spaces": (b) => {
        const body = b as { name: string };
        if (body.name === "alice") {
          return [
            409,
            { error: { code: "conflict", message: "taken", details: { reason: "slug_taken" } } },
          ];
        }
        return [201, { ...SPACE, ...body }];
      },
    });
    const root = await mount(h(NewSpace, { onCreated: (n: string) => (created = n) }));
    act(() => (root.querySelector("button.space-new") as HTMLButtonElement).click());
    const dialog = root.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog).not.toBeNull();
    type(field(dialog, "Title"), "Design Team");
    expect(field(dialog, "Name").value).toBe("design-team");

    type(field(dialog, "Name"), "Bad Name");
    await submit(dialog.querySelector("form"));
    expect(dialog.textContent).toContain("Use lowercase letters");

    type(field(dialog, "Name"), "alice");
    await submit(dialog.querySelector("form"));
    await flush();
    expect(root.textContent).toContain("is already a person or a space");

    type(field(dialog, "Name"), "design");
    await submit(root.querySelector('[role="dialog"] form'));
    await flush();
    expect(calls.at(-1)).toMatchObject({
      body: { name: "design", title: "Design Team", default_visibility: "private" },
    });
    expect(created).toBe("design");
    expect(root.querySelector('[role="dialog"]')).toBeNull();
  });
});
