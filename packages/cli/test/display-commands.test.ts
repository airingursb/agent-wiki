import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { COMMANDS } from "../src/run.js";
import { cli, SERVER, useRealServer } from "./helpers/real-server.js";

/** `awiki display` and `awiki open` (#90) against the real server app. */
useRealServer();

async function published(handle: string, name: string) {
  const c = await cli(handle);
  await writeFile(c.file(name), "# Page\n\n## One\n\nbody\n");
  const pub = await c.j("publish", name);
  return { ...c, id: pub.page.id as string };
}

const err = (r: { stderr: string }) => JSON.parse(r.stderr).error;

describe("display", () => {
  it("changes only the settings passed, and --reset restores the defaults", async () => {
    const a = await published("alice", "display.md");
    const out = await a.j("display", "./display.md", "--header", "none", "--toc", "off");
    expect(out.display).toEqual({
      header: "none",
      toc: "off",
      comments: "on",
      present: "auto",
      meta: "on",
    });
    expect(out.page.title).toMatchObject({ untrusted: true, text: "Page" });
    expect((await a.j("display", a.id, "--meta", "off")).display).toMatchObject({
      header: "none",
      meta: "off",
    });
    const reset = await a.j("display", a.id, "--reset", "--comments", "readonly");
    expect(reset.display).toEqual({
      header: "full",
      toc: "auto",
      comments: "readonly",
      present: "auto",
      meta: "on",
    });
    const human = await a.r("display", a.id, "--reset");
    expect(human.stdout).toMatch(/header=full {2}toc=auto {2}comments=on/);
  });

  it("--comments off stops awiki comment", async () => {
    const a = await published("alice", "quiet.md");
    await a.j("comment", a.id, "--body", "before");
    await a.j("display", a.id, "--comments", "off");
    const r = await a.r("comment", a.id, "--body", "after", "--json");
    expect(r.code).toBe(4);
    expect(err(r).code).toBe("forbidden");
  });

  it("needs edit access and rejects bad values before calling the server", async () => {
    const a = await published("alice", "guard.md");
    await a.j("share", a.id, "--visibility", "internal");
    const b = await cli("bob");
    const denied = await b.r("display", a.id, "--toc", "on", "--json");
    expect(denied.code).toBe(4);
    expect(err(denied)).toMatchObject({ code: "forbidden" });
    for (const argv of [
      ["display", a.id],
      ["display", a.id, "--header", "tiny"],
      ["display", a.id, "--comments", "maybe"],
    ]) {
      const r = await a.r(...argv, "--json");
      expect(r.code, argv.join(" ")).toBe(2);
      expect(err(r).code).toBe("invalid_argument");
    }
  });
});

describe("open", () => {
  it("prints the reader URL, with the version from the selector", async () => {
    const a = await published("alice", "open.md");
    expect(await a.j("open", "./open.md")).toEqual({
      page: a.id,
      url: `${SERVER}/p/${a.id}`,
      opened: false,
    });
    expect((await a.j("open", `${a.id}@1`)).url).toBe(`${SERVER}/p/${a.id}@v1`);
    expect((await a.r("open", a.id)).stdout).toBe(`${SERVER}/p/${a.id}\n`);
  });

  it("opens the browser only on a terminal, and not with --print", async () => {
    const a = await published("alice", "tty.md");
    const opened: string[] = [];
    a.io.stdoutIsTTY = true;
    a.io.openUrl = (url) => opened.push(url);
    expect((await a.j("open", a.id)).opened).toBe(true);
    expect((await a.j("open", a.id, "--print")).opened).toBe(false);
    expect(opened).toEqual([`${SERVER}/p/${a.id}`]);
  });

  it("checks read access first", async () => {
    const a = await published("alice", "private.md");
    const b = await cli("bob");
    const r = await b.r("open", a.id, "--json");
    expect(r.code).toBe(5);
    expect(err(r).code).toBe("not_found");
  });
});

describe("CLI parity fixture (hard rule 1)", () => {
  it("names only commands the CLI has", () => {
    const fixture = new URL("../../server/test/fixtures/write-routes-cli.txt", import.meta.url);
    const missing: string[] = [];
    for (const line of readFileSync(fixture, "utf8").split("\n")) {
      if (line.trim() === "" || line.startsWith("#")) continue;
      const commands = line.split(" -> ")[1] ?? "";
      for (const m of commands.matchAll(/awiki ([a-z]+)/g)) {
        if (!(m[1] && m[1] in COMMANDS)) missing.push(`${m[0]} (${line.split(" -> ")[0]})`);
      }
    }
    expect(missing).toEqual([]);
  });
});

describe("subscribe", () => {
  it("follows and stops following, and is safe to repeat", async () => {
    const a = await published("alice", "follow.md");
    await a.j("share", a.id, "--visibility", "internal");
    const b = await cli("bob");
    const on = await b.j("subscribe", a.id);
    expect(on.subscription).toEqual({ page: a.id, created_at: expect.any(Number) });
    expect((await b.j("subscribe", a.id)).subscription).toEqual(on.subscription);
    expect(await b.j("unsubscribe", a.id)).toEqual({ page: a.id, subscribed: false });
    expect((await b.r("unsubscribe", a.id)).stdout).toBe(`not following ${a.id}\n`);
    const hidden = await published("alice", "hidden.md");
    const r = await b.r("subscribe", hidden.id, "--json");
    expect(r.code).toBe(5);
  });
});
