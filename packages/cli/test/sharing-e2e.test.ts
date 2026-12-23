import { writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { cli, useRealServer } from "./helpers/real-server.js";

/**
 * Share links and access requests (#121) end to end: the `awiki` commands
 * against the real server app, including roadmap §20.3 acceptance item 3.
 */
useRealServer();

const err = (r: { stderr: string }) => JSON.parse(r.stderr).error;

async function published(handle: string, name: string) {
  const c = await cli(handle);
  await writeFile(c.file(name), "# Plan\n\nprivate notes\n");
  const pub = await c.j("publish", name);
  return { ...c, id: pub.page.id as string };
}

describe("access requests (§20.3 acceptance item 3)", () => {
  it("a member hits a private page, requests access, the owner approves from the CLI, the member can read", async () => {
    const alice = await published("alice", "plan.md");
    const bob = await cli("bob");
    expect((await bob.r("read", alice.id, "--json")).code).toBe(5);

    const sent = await bob.r(
      "access",
      "request",
      alice.id,
      "--message",
      "for the review on Friday",
    );
    expect(sent.code, sent.stderr).toBe(0);
    // A request for a page that doesn't exist reads exactly the same (D38).
    const ghost = await bob.r(
      "access",
      "request",
      "pg_0000000000aa",
      "--message",
      "for the review on Friday",
    );
    expect(ghost.code).toBe(0);
    expect(ghost.stdout.replaceAll("pg_0000000000aa", alice.id)).toBe(sent.stdout);

    // Airing's notifications (D40) pick the request up for the page's manager only.
    const bell = await alice.j("notifications");
    expect(bell.items.map((n: { kind: string }) => n.kind)).toContain("access_request");
    expect((await bob.j("notifications")).items).toHaveLength(0);

    const pending = await alice.j("access", "pending");
    expect(pending.items).toHaveLength(1);
    const req = pending.items[0];
    expect(req).toMatchObject({ page: { id: alice.id }, scope: "read", state: "pending" });
    expect(req.message).toMatchObject({ untrusted: true, text: "for the review on Friday" });
    expect((await bob.j("access", "pending")).items).toHaveLength(0);

    const approved = (await alice.j("access", "decide", req.id, "--approve")).access_request;
    expect(approved).toMatchObject({ state: "approved", decided_scope: "read" });
    const read = await bob.j("read", alice.id);
    // The approval reaches Bob as "shared with you", from the grant (D40).
    expect((await bob.j("notifications")).items.map((n: { kind: string }) => n.kind)).toContain(
      "shared",
    );
    expect(read.markdown.text).toContain("private notes");

    const again = await alice.r("access", "decide", req.id, "--reject", "--json");
    expect(again.code).toBe(6);
    expect(err(again).details.reason).toBe("access_request_decided");

    // Bob can read now, so asking for read again tells him he already has it.
    const has = await bob.r("access", "request", alice.id, "--json");
    expect(has.code).toBe(6);
    expect(err(has).details.reason).toBe("already_has_access");
  });

  it("a rejected request leaves the page unreadable and is gone from pending", async () => {
    const alice = await published("alice", "rejected.md");
    const bob = await cli("bob");
    await bob.j("access", "request", alice.id, "--scope", "edit");
    const [req] = (await alice.j("access", "pending", "--page", alice.id)).items;
    expect(req.scope).toBe("edit");
    expect((await alice.j("access", "decide", req.id, "--reject")).access_request.state).toBe(
      "rejected",
    );
    expect((await bob.r("read", alice.id, "--json")).code).toBe(5);
    expect((await alice.j("access", "pending", "--page", alice.id)).items).toHaveLength(0);
  });
});

describe("share links", () => {
  it("create, redeem from the URL, list, revoke", async () => {
    const alice = await published("alice", "linked.md");
    const bob = await cli("bob");

    const made = await alice.j(
      "share-link",
      alice.id,
      "--scope",
      "read",
      "--max-uses",
      "2",
      "--note",
      "for bob",
    );
    expect(made.url).toMatch(/^http:\/\/localhost:7420\/share#[A-Za-z0-9_-]{43}$/);

    const redeemed = await bob.j("share-link", "redeem", made.url);
    expect(redeemed).toMatchObject({ page: { id: alice.id }, scope: "read", granted: true });
    expect((await bob.j("read", alice.id)).markdown.text).toContain("private notes");
    // Already has access: no use counted.
    expect((await bob.j("share-link", "redeem", made.url)).granted).toBe(false);

    const [link] = (await alice.j("share-link", "ls", alice.id)).items;
    expect(link).toMatchObject({ id: made.share_link.id, uses: 1, max_uses: 2, state: "active" });
    expect(JSON.stringify(link)).not.toContain(made.secret);

    await alice.j("share-link", "revoke", link.id);
    const root = await cli("root");
    const dead = await root.r("share-link", "redeem", made.url, "--json");
    expect(dead.code).toBe(5);
    // Revoking keeps the grant the link made.
    expect((await bob.r("read", alice.id, "--json")).code).toBe(0);
  });

  it("only managers can make links", async () => {
    const alice = await published("alice", "managers.md");
    const bob = await cli("bob");
    expect((await bob.r("share-link", alice.id, "--json")).code).toBe(5);
  });
});
