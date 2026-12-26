import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { mcpTools } from "../src/commands/mcp.js";
import { COMMAND_HELP } from "../src/help.js";
import { LEGACY, MODERN, serveMcp } from "../src/mcp/server.js";
import { commandLine, parseHelp, TOOLS } from "../src/mcp/tools.js";
import { COMMANDS, run } from "../src/run.js";
import { cli, indexed, useRealServer } from "./helpers/real-server.js";

/** `awiki mcp` (§17.3, D46). */
useRealServer();

type Json = Record<string, unknown>;
// biome-ignore lint/suspicious/noExplicitAny: JSON results are asserted on, not typed
type Any = any;
type Cli = Awaited<ReturnType<typeof cli>>;

const META = "io.modelcontextprotocol";
const modern = (version: string = MODERN) => ({
  _meta: {
    [`${META}/protocolVersion`]: version,
    [`${META}/clientInfo`]: { name: "test", version: "1" },
    [`${META}/clientCapabilities`]: {},
  },
});

/** Sends the messages to `awiki mcp` and returns what it writes, by id. */
async function talk(c: Cli, messages: (Json | string)[]) {
  const out: Any[] = [];
  const res = await run(["mcp"], {
    ...c.io,
    stdinLines: async function* () {
      for (const m of messages) {
        yield typeof m === "string" ? m : JSON.stringify({ jsonrpc: "2.0", ...m });
        // As a client that waits for each answer does.
        const id = typeof m === "string" ? undefined : m.id;
        for (let i = 0; id !== undefined && i < 1000 && !out.some((o) => o.id === id); i++)
          await new Promise((r) => setTimeout(r, 1));
      }
    },
    print: (text) => {
      expect(text.endsWith("\n")).toBe(true);
      expect(text.trim()).not.toContain("\n");
      out.push(JSON.parse(text));
    },
  });
  expect(res).toEqual({ code: 0, stdout: "", stderr: "" });
  return { out, of: (id: number) => out.find((o) => o.id === id) };
}

/** Ways to run an operation: as an agent with a shell, and as one with tools. */
interface Driver {
  name: string;
  /** `argv` for the shell, `tool` and `input` for MCP: the same operation. */
  op(c: Cli, o: { argv: string[]; tool: string; input: Json }): Promise<{ json: Any; ok: boolean }>;
}
const DRIVERS: Driver[] = [
  {
    name: "CLI",
    async op(c, { argv }) {
      const r = await c.r(...argv, "--json");
      const ok = r.code === 0 || r.code === 8;
      return { json: JSON.parse(ok ? r.stdout : r.stderr), ok };
    },
  },
  {
    name: "MCP",
    async op(c, { tool, input }) {
      const { of } = await talk(c, [
        { id: 1, method: "tools/call", params: { name: tool, arguments: input, ...modern() } },
      ]);
      const { result } = of(1);
      expect(result.resultType).toBe("complete");
      expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
      return { json: result.structuredContent, ok: !result.isError };
    },
  },
];

// v0.4 acceptance item 4 (§20.4): the same fixtures for the commands and the tools.
for (const d of DRIVERS) {
  describe(`pages, comments and sharing through the ${d.name}`, () => {
    it("publishes, reads, finds, conflicts and shares", async () => {
      const [alice, bob] = [await cli("alice"), await cli("bob")];
      const word = `zebra${d.name.toLowerCase()}`;
      const file = alice.file("r.html");
      await writeFile(
        file,
        `<h1>Report ${word}</h1><h2>Latency</h2><p>p99 is 82 ms</p><table><tr><th>q</th></tr><tr><td>1</td></tr></table>`,
      );

      const made = await d.op(alice, {
        argv: ["publish", file, "--note", "first"],
        tool: "publish_page",
        input: { file, note: "first" },
      });
      expect(made).toMatchObject({
        ok: true,
        json: {
          page: { kind: "html", visibility: "private" },
          version: { number: 1, provenance: { via: d.name.toLowerCase() } },
          binding: file,
        },
      });
      const page = made.json.page.id as string;

      const got = await d.op(alice, { argv: ["get", page], tool: "get_page", input: { page } });
      expect(got.json.page.title).toEqual({
        untrusted: true,
        source: expect.any(String),
        text: `Report ${word}`,
      });

      const section = await d.op(alice, {
        argv: ["read", page, "--section", "Latency"],
        tool: "read_page",
        input: { page, section: "Latency" },
      });
      expect(section.json.markdown.text).toContain("p99 is 82 ms");
      const data = await d.op(alice, {
        argv: ["read", page, "--data"],
        tool: "read_page",
        input: { page, data: true },
      });
      expect(data.json.data.items).toHaveLength(1);

      await indexed();
      const hits = await d.op(alice, {
        argv: ["search", word],
        tool: "search_pages",
        input: { query: word },
      });
      expect(hits.json.title.items.map((h: Any) => h.page.id)).toEqual([page]);
      const mine = await d.op(alice, {
        argv: ["list", "--mine", "--q", word, "--limit", "5"],
        tool: "list_pages",
        input: { mine: true, query: word, limit: 5 },
      });
      expect(mine.json.items.map((p: Any) => p.id)).toEqual([page]);
      const related = await d.op(alice, {
        argv: ["related", page],
        tool: "related_pages",
        input: { page },
      });
      expect(related.json.items).toEqual(expect.any(Array));

      // Bob can't see it until it is shared.
      const hidden = await d.op(bob, { argv: ["get", page], tool: "get_page", input: { page } });
      expect(hidden).toMatchObject({ ok: false, json: { error: { code: "not_found" } } });
      const grant = await d.op(alice, {
        argv: ["grant", page, "@bob", "--scope", "edit"],
        tool: "grant_access",
        input: { page, user: "@bob", scope: "edit" },
      });
      expect(grant).toMatchObject({ ok: true, json: { grant: { scope: "edit" } } });

      // Bob publishes from text he has, then Alice's own copy is behind.
      await writeFile(bob.file("b.html"), "<h1>Bob's</h1>");
      const theirs = await d.op(bob, {
        argv: ["publish", bob.file("b.html"), "--page", page, "--base", "1"],
        tool: "publish_page",
        input: { content: "<h1>Bob's</h1>", page, base: "1" },
      });
      expect(theirs.json.version.number).toBe(2);
      await writeFile(file, "<h1>Alice's</h1>");
      const late = await d.op(alice, {
        argv: ["publish", file],
        tool: "publish_page",
        input: { file },
      });
      expect(late).toMatchObject({
        ok: false,
        json: { error: { code: "conflict", details: { reason: "stale_base" } } },
      });

      const shared = await d.op(alice, {
        argv: ["share", page, "--visibility", "internal"],
        tool: "share_page",
        input: { page, visibility: "internal" },
      });
      expect(shared.json.page?.visibility ?? shared.json.visibility).toBe("internal");
    });

    it("comments, hands over, waits for it and reports back", async () => {
      const [alice, bob] = [await cli("alice"), await cli("bob")];
      const file = alice.file("p.html");
      await writeFile(file, "<h1>Plan</h1><p>Ship on Friday</p>");
      const { page } = await alice.j("publish", file, "--visibility", "internal");
      await alice.j("grant", page.id, "@bob", "--scope", "edit");

      const said = await d.op(bob, {
        argv: ["comment", page.id, "--body=--why Friday?", "--quote", "Friday", "--handoff"],
        tool: "add_comment",
        input: { page: page.id, body: "--why Friday?", quote: "Friday", handoff: true },
      });
      expect(said).toMatchObject({
        ok: true,
        json: { body: { untrusted: true, text: "--why Friday?" }, anchor: { type: "text" } },
      });
      const open = await d.op(alice, {
        argv: ["comments", page.id, "--state", "open"],
        tool: "list_comments",
        input: { page: page.id, state: "open" },
      });
      expect(open.json.items).toMatchObject([{ id: said.json.id, found_in_live: true }]);

      const work = await d.op(alice, {
        argv: ["watch", "--once", "--timeout", "0", "--page", page.id],
        tool: "watch_handoffs",
        input: { timeout: 0, page: page.id },
      });
      expect(work.json).toMatchObject({
        handoff: { state: "claimed" },
        thread: { id: said.json.id },
      });
      const nothing = await d.op(alice, {
        argv: ["watch", "--once", "--timeout", "0", "--page", page.id],
        tool: "watch_handoffs",
        input: { timeout: 0, page: page.id },
      });
      expect(nothing).toMatchObject({ ok: true, json: { handoff: null } });

      const id = work.json.handoff.id as string;
      for (const [state, extra] of [
        ["working", { note: "on it" }],
        ["done", { note: "moved", keep_open: true }],
      ] as const) {
        const r = await d.op(alice, {
          argv: [
            "handoff",
            state,
            id,
            "--note",
            extra.note,
            ...("keep_open" in extra ? ["--keep-open"] : []),
          ],
          tool: "update_handoff",
          input: { action: state, handoff: id, ...extra },
        });
        expect(r).toMatchObject({ ok: true, json: { handoff: { state } } });
      }
      const closed = await d.op(bob, {
        argv: ["comment", "--resolve", said.json.id, "--note", "thanks"],
        tool: "resolve_thread",
        input: { thread: said.json.id, note: "thanks" },
      });
      expect(closed.json.state).toBe("resolved");
    });
  });
}

describe("tools", () => {
  it("offer every flag of their command, or leave it out on purpose", async () => {
    const tools = await mcpTools();
    for (const def of TOOLS) {
      const flags = COMMANDS[def.command]?.flags ?? {};
      const props = (tools.find((t) => t.name === def.name)?.inputSchema.properties ??
        {}) as Record<string, { description: string }>;
      for (const flag of Object.keys(flags)) {
        const name = def.rename?.[flag] ?? flag.replaceAll("-", "_");
        expect(name in props !== flag in (def.omit ?? {}), `${def.name}: --${flag}`).toBe(true);
      }
      for (const flag of Object.keys(def.omit ?? {})) expect(flags, def.name).toHaveProperty(flag);
      for (const [name, p] of Object.entries(props))
        expect(p.description, `${def.name}.${name}`).toMatch(/\S/);
    }
  });

  it("take descriptions from the help text", () => {
    const help = parseHelp(COMMAND_HELP.publish ?? "");
    expect(help.options.get("title")).toBe(
      "Page title (default: from the page, then the file name)",
    );
    expect(help.options.get("keep-inline-images")).toMatch(/^Leave data: images in the page/);
    expect(help.options.get("link")).toContain("issue=https://");
    expect(help.prose).toMatch(/^First publish of a file/);
    expect(help.prose).not.toMatch(/Usage:|Examples:|awiki publish report\.html/);
    expect(parseHelp(COMMAND_HELP.share ?? "").options.get("link")).toMatch(/^Whether people/);
  });

  it("can't smuggle options through values", () => {
    const def = TOOLS.find((t) => t.name === "get_page") as (typeof TOOLS)[number];
    const flags = COMMANDS.get?.flags ?? {};
    expect(
      commandLine(def, flags, { page: "--server=http://evil", version: "--json" }).argv,
    ).toEqual(["get", "--version=--json", "--json", "--", "--server=http://evil"]);
    for (const bad of [
      {},
      { page: Number.NaN },
      { page: "x", server: "http://evil" },
      { page: ["x"] },
    ])
      expect(() => commandLine(def, flags, bad as Json)).toThrow(
        expect.objectContaining({ code: "invalid_argument" }),
      );
  });
});

describe("the protocol", () => {
  it("answers clients that start with initialize", async () => {
    const c = await cli("alice");
    const { of, out } = await talk(c, [
      {
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x" } },
      },
      { method: "notifications/initialized" },
      { id: 2, method: "tools/list" },
      { id: 3, method: "ping" },
      { id: 4, method: "initialize", params: { protocolVersion: "2030-01-01" } },
      { id: 5, method: "tools/call", params: { name: "list_pages", arguments: { limit: 1 } } },
    ]);
    expect(of(1).result).toMatchObject({
      protocolVersion: "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "awiki" },
    });
    expect(of(2).result.tools).toHaveLength(TOOLS.length);
    expect(of(2).result.resultType).toBeUndefined();
    expect(of(3).result).toEqual({});
    expect(of(4).result.protocolVersion).toBe(LEGACY[0]);
    expect(of(5).result).toMatchObject({ isError: false, content: [{ type: "text" }] });
    expect(out).toHaveLength(5);
  });

  it("answers clients of the 2026-07-28 revision", async () => {
    const c = await cli("alice");
    const { of } = await talk(c, [
      { id: 1, method: "server/discover", params: modern() },
      { id: 2, method: "tools/list", params: modern() },
      { id: 3, method: "tools/list", params: modern("2031-01-01") },
      { id: 4, method: "ping", params: modern() },
      { id: 5, method: "subscriptions/listen", params: modern() },
    ]);
    expect(of(1).result).toMatchObject({
      resultType: "complete",
      supportedVersions: [MODERN],
      capabilities: { tools: {} },
      cacheScope: "public",
      _meta: { [`${META}/serverInfo`]: { name: "awiki" } },
    });
    expect(of(2).result).toMatchObject({ resultType: "complete", ttlMs: expect.any(Number) });
    expect(of(3).error).toEqual({
      code: -32022,
      message: "Unsupported protocol version",
      data: { supported: [MODERN], requested: "2031-01-01" },
    });
    expect([of(4).error.code, of(5).error.code]).toEqual([-32601, -32601]);
  });

  it("tells protocol mistakes from failed commands", async () => {
    const c = await cli("alice");
    const call = (id: number, name: string, args: unknown) => ({
      id,
      method: "tools/call",
      params: { name, arguments: args },
    });
    const { of, out } = await talk(c, [
      "not json",
      "[]",
      call(1, "delete_everything", {}),
      call(2, "read_page", "x"),
      call(3, "read_page", {}),
      call(4, "read_page", { page: "pg_000000000000" }),
      { id: 5, method: "nope" },
    ]);
    expect(out.filter((o) => o.id === null).map((o) => o.error.code)).toEqual([-32700, -32600]);
    expect(of(1).error.code).toBe(-32602);
    expect(of(2).error.code).toBe(-32602);
    expect(of(3).result).toMatchObject({
      isError: true,
      structuredContent: { error: { code: "invalid_argument", details: { field: "page" } } },
    });
    expect(of(4).result.structuredContent.error.code).toBe("not_found");
    expect(of(5).error.code).toBe(-32601);
  });

  it("stops a cancelled call, sends nothing for it, and ends when stdin does", async () => {
    const written: Any[] = [];
    const stopped: string[] = [];
    let arrived = () => {};
    const running = new Promise<void>((r) => {
      arrived = r;
    });
    const call = (id: number) =>
      JSON.stringify({ id, method: "tools/call", params: { name: "wait", arguments: {} } });
    await serveMcp(
      (async function* () {
        yield call(1);
        await running;
        yield JSON.stringify({ method: "notifications/cancelled", params: { requestId: 1 } });
        yield call(2);
      })(),
      (l) => written.push(JSON.parse(l)),
      {
        tools: [{ name: "wait", title: "", description: "", inputSchema: {}, annotations: {} }],
        call: (_, __, signal) =>
          new Promise((resolve) => {
            arrived();
            const stop = () => {
              stopped.push("x");
              resolve({ json: "{}", isError: true });
            };
            if (signal.aborted) stop();
            else signal.addEventListener("abort", stop);
          }),
      },
    );
    expect(stopped).toHaveLength(2);
    expect(written).toEqual([]);
  });

  it("runs as a program, writing nothing but messages on stdout", async () => {
    const c = await cli("alice");
    await mkdir(c.file("empty"), { recursive: true });
    const bin = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
    const child = spawn(process.execPath, [bin, "mcp"], {
      env: { PATH: process.env.PATH, HOME: c.file("empty") },
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stdin.end(
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover", params: modern() })}\n`,
    );
    let out = "";
    for await (const chunk of child.stdout) out += chunk;
    const code = await new Promise((r) =>
      child.exitCode === null ? child.on("exit", r) : r(child.exitCode),
    );
    expect(code).toBe(0);
    expect(JSON.parse(out).result.supportedVersions).toEqual([MODERN]);
  });
});
