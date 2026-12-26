/** `awiki mcp` (§17.3, D46): this CLI's page, comment and sharing commands as MCP tools over stdio. */
import { AwikiError, isAwikiError } from "@awiki/core";
import type { ParsedArgs } from "../args.js";
import type { Ctx, Io, Output } from "../context.js";
import { serveMcp, type ToolOutcome } from "../mcp/server.js";
import { commandLine, TOOLS, toolList } from "../mcp/tools.js";

export const MCP_FLAGS = {} as const;

/** Loaded when used: run.ts imports this file. */
const cli = () => import("../run.js");

export async function mcpTools() {
  const { COMMANDS } = await cli();
  return toolList((command) => COMMANDS[command]?.flags ?? {});
}

/** Runs one tool as the command it stands for. */
export async function callTool(
  io: Io,
  name: string,
  input: Record<string, unknown>,
  signal: AbortSignal,
): Promise<ToolOutcome> {
  const def = TOOLS.find((t) => t.name === name);
  if (!def) throw new Error(`no tool ${name}`);
  const { COMMANDS, run } = await cli();
  let line: ReturnType<typeof commandLine>;
  try {
    line = commandLine(def, COMMANDS[def.command]?.flags ?? {}, input);
  } catch (err) {
    if (!isAwikiError(err)) throw err;
    return { json: JSON.stringify(err), isError: true };
  }
  const { promptSecret: _p, confirm: _c, print: _w, stdinLines: _l, ...rest } = io;
  const res = await run(line.argv, {
    ...rest,
    client: "awiki-mcp",
    readStdin: async () => line.stdin,
    openUrl: () => {},
    fetch: (url, init) =>
      io.fetch(url, {
        ...init,
        signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal,
      }),
  });
  // Exit 8 is `awiki watch` with nothing to report, not a failure.
  const isError = res.code !== 0 && res.code !== 8;
  return { json: (isError ? res.stderr : res.stdout).trim(), isError };
}

export async function mcp(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const { stdinLines, print } = ctx.io;
  if (args.positionals.length > 0 || !stdinLines || !print) {
    throw new AwikiError("invalid_argument", "`awiki mcp` takes no arguments.", {
      hint: "An MCP client starts it and talks to it over stdin and stdout.",
      next: ["awiki help mcp"],
    });
  }
  await serveMcp(stdinLines(), print, {
    tools: await mcpTools(),
    call: (name, input, signal) => callTool(ctx.io, name, input, signal),
  });
  return { stdout: "" };
}
