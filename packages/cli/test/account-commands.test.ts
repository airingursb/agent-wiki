import { writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { parseDays, parseInviteUrl } from "../src/commands/account.js";
import { run } from "../src/run.js";
import { call, cli, PASSWORD, SERVER, useRealServer } from "./helpers/real-server.js";

useRealServer();

const ALL = ["read", "write", "comment", "share", "tokens", "admin"];
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9]);

describe("account commands against the real server (D30, D33)", () => {
  it("profile set --name, --avatar and --no-avatar", async () => {
    const c = await cli("bob");
    expect((await c.j("profile")).user.handle).toBe("bob");
    const named = await c.j("profile", "set", "--name", "Bob Builder");
    expect(named.user.display_name).toBe("Bob Builder");
    await writeFile(c.file("me.png"), PNG);
    const pic = await c.j("profile", "set", "--avatar", "me.png");
    expect(pic.user.avatar_url).toMatch(/^\/api\/v1\/users\/usr_[0-9a-z]{12}\/avatar\?v=/);
    await writeFile(c.file("me.svg"), "<svg/>");
    const svg = await c.r("profile", "set", "--avatar", "me.svg", "--json");
    expect(svg.code).toBe(2);
    expect((await c.j("profile", "set", "--no-avatar")).user.avatar_url).toBeNull();
    const nothing = await c.r("profile", "set", "--json");
    expect(nothing.code).toBe(2);
  });

  it("password reads the current and new password from stdin", async () => {
    const lines = [`${PASSWORD}\nshort\n`, `${PASSWORD}\na brand new password\n`];
    const c = await cli("bob", { stdin: () => lines.shift() ?? "" });
    const short = await c.r("password", "--json");
    expect(short.code).toBe(2);
    expect(await c.j("password")).toEqual({ changed: true });
    const login = await call("/api/v1/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ handle: "bob", password: "a brand new password" }),
    });
    expect(login.status).toBe(200);
  });

  it("sessions ls and revoke --all need the tokens scope", async () => {
    const plain = await cli("alice");
    expect((await plain.r("sessions", "ls", "--json")).code).toBe(4);
    const c = await cli("alice", { scopes: ["read", "tokens"] });
    await call("/api/v1/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json", origin: SERVER },
      body: JSON.stringify({ handle: "alice", password: PASSWORD }),
    });
    const ls = await c.j("sessions", "ls");
    expect(ls.items.length).toBeGreaterThan(0);
    const ended = await c.j("sessions", "revoke", "--all");
    expect(ended.ended).toBe(ls.items.length);
    expect((await c.j("sessions", "ls")).items).toEqual([]);
  });

  it("invite create, ls, accept and revoke", async () => {
    const member = await cli("alice", { scopes: ALL });
    expect((await member.r("invite", "create", "--json")).code).toBe(4);

    const admin = await cli("root", { scopes: ALL });
    const created = await admin.j(
      "invite",
      "create",
      "--role",
      "visitor",
      "--expires",
      "3d",
      "--note",
      "Jordan",
    );
    expect(created.invite).toMatchObject({ role: "visitor", note: "Jordan", state: "open" });
    expect(created.url).toMatch(new RegExp(`^${SERVER}/invite#[A-Za-z0-9_-]{43}$`));

    const joiner = await cli("alice", { stdin: () => "jordans long password\n" });
    const joined = await joiner.j(
      "invite",
      "accept",
      created.url,
      "--handle",
      "jordan",
      "--name",
      "Jordan Lee",
    );
    expect(joined).toMatchObject({
      role: "visitor",
      user: { handle: "jordan" },
      next: [`awiki login ${SERVER}`],
    });
    const again = await joiner.r(
      "invite",
      "accept",
      created.url,
      "--handle",
      "jordan2",
      "--name",
      "J",
      "--json",
    );
    expect(again.code).toBe(5);

    const ls = await admin.j("invite", "ls");
    expect(ls.items[0]).toMatchObject({ state: "used", used_by: { handle: "jordan" } });

    const second = await admin.j("invite", "create");
    expect(await admin.j("invite", "revoke", second.invite.id)).toEqual({
      revoked: second.invite.id,
    });
    expect((await admin.r("invite", "revoke", "inv_nope", "--json")).code).toBe(2);
  });

  it("parses --expires and invite links", () => {
    expect(parseDays(undefined)).toBe(7);
    expect(parseDays("30d")).toBe(30);
    expect(() => parseDays("31d")).toThrow(/expires/);
    expect(() => parseDays("2w")).toThrow();
    const code = "a".repeat(43);
    expect(parseInviteUrl(`https://w.example/invite#${code}`)).toEqual({
      server: "https://w.example",
      code,
    });
    expect(() => parseInviteUrl("https://w.example/p/pg_x")).toThrow(/invite link/);
  });

  it("has help for every account command", async () => {
    for (const cmd of ["profile", "password", "sessions", "invite"]) {
      const res = await run([cmd, "--help"]);
      expect(res.stdout).toContain(`Usage: awiki ${cmd}`);
    }
  });
});
