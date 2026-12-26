import type { AwikiError } from "@awiki/core";
import { ApiClient, type Fetch } from "./client.js";
import { type Config, loadConfig, resolveServer } from "./config.js";
import { tokenFor } from "./credentials.js";
import type { Env, Paths } from "./paths.js";
import { clientString } from "./provenance.js";

/** Everything a command touches outside its arguments, injected so tests need no real process. */
export interface Io {
  env: Env;
  cwd: string;
  home: string;
  hostname: string;
  platform: NodeJS.Platform;
  fetch: Fetch;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  readStdin: () => Promise<string>;
  /** Stdin line by line, for `awiki mcp`. */
  stdinLines?: () => AsyncIterable<string>;
  /** The program name in provenance and `User-Agent`; default `awiki`. */
  client?: "awiki-mcp";
  /** Asks for a secret on a terminal without echoing it. Absent when stdin isn't a TTY. */
  promptSecret?: (label: string) => Promise<string>;
  /** Asks a yes/no question on a terminal. Absent when stdin isn't a TTY. */
  confirm?: (question: string) => Promise<boolean>;
  /** Human progress and instructions; never mixed into `--json` stdout. */
  log: (line: string) => void;
  /** Opens a URL in the user's browser, best effort. */
  openUrl: (url: string) => void;
  stdoutIsTTY: boolean;
  /** Writes to stdout right away; long-running commands (`server`) print before they return. */
  print?: (text: string) => void;
  /**
   * Runs this CLI again with `args` as a background process that outlives this
   * one, its output going to `logFile` (`awiki review`).
   */
  startDetached?: (args: string[], logFile: string) => Promise<{ exited: Promise<unknown> }>;
  /** Resolves with the signal name when the process is asked to stop (SIGINT, SIGTERM). */
  waitForShutdown?: () => Promise<string>;
}

export interface Ctx {
  io: Io;
  paths: Paths;
  json: boolean;
}

export interface Output {
  stdout: string;
  /** Defaults to 0. */
  code?: number;
}

/**
 * A command that failed but still has a report for stdout (`server verify`).
 * `run()` prints `stdout` as usual and renders `error` on stderr with its exit
 * code, like any other thrown AwikiError (AGENTS.md hard rule 2).
 */
export class FailedWithReport extends Error {
  constructor(
    readonly error: AwikiError,
    readonly stdout: string,
  ) {
    super(error.message);
    this.name = "FailedWithReport";
  }
}

export async function serverFor(
  ctx: Ctx,
  flag: string | undefined,
  selectorOrigin: string | null = null,
): Promise<{ server: string; config: Config }> {
  const config = await loadConfig(ctx.paths);
  return { server: resolveServer({ selectorOrigin, flag, env: ctx.io.env }, config), config };
}

export async function clientFor(
  ctx: Ctx,
  server: string,
  token?: string | null,
): Promise<ApiClient> {
  const resolved = token === undefined ? await tokenFor(ctx.paths, server, ctx.io.env) : token;
  return new ApiClient({
    server,
    token: resolved,
    fetch: ctx.io.fetch,
    sleep: ctx.io.sleep,
    userAgent: clientString(ctx.io.client),
  });
}

export function emit(ctx: Ctx, json: unknown, human: string): Output {
  return { stdout: ctx.json ? `${JSON.stringify(json)}\n` : `${human}\n` };
}
