import { homedir, hostname } from "node:os";
import { createInterface } from "node:readline";
import { AwikiError, VERSION } from "@awiki/core";
import { type FlagSpec, parseArgs } from "./args.js";
import { ACCESS_FLAGS, access } from "./commands/access.js";
import {
  INVITE_FLAGS,
  invite,
  PASSWORD_FLAGS,
  PROFILE_FLAGS,
  password,
  profile,
  SESSIONS_FLAGS,
  sessions,
} from "./commands/account.js";
import { ASSET_FLAGS, asset } from "./commands/asset.js";
import { LOGIN_FLAGS, LOGOUT_FLAGS, login, logout, WHOAMI_FLAGS, whoami } from "./commands/auth.js";
import {
  COMMENT_FLAGS,
  COMMENTS_FLAGS,
  comment,
  comments,
  REACT_FLAGS,
  react,
} from "./commands/comment.js";
import { DISPLAY_FLAGS, display, OPEN_FLAGS, open } from "./commands/display.js";
import { FOLDER_FLAGS, folder } from "./commands/folder.js";
import { HANDOFF_FLAGS, handoff, WATCH_FLAGS, watch } from "./commands/handoff.js";
import { HOOK_FLAGS, hook } from "./commands/hook.js";
import { LINK_FLAGS, link } from "./commands/link.js";
import {
  DELETE_FLAGS,
  deleteCommand,
  GRANT_FLAGS,
  grant,
  MV_FLAGS,
  mv,
  RESTORE_FLAGS,
  restore,
  SHARE_FLAGS,
  share,
  UNGRANT_FLAGS,
  ungrant,
} from "./commands/manage.js";
import { MCP_FLAGS, mcp } from "./commands/mcp.js";
import { NOTIFICATIONS_FLAGS, notifications } from "./commands/notifications.js";
import { PDF_FLAGS, pdf } from "./commands/pdf.js";
import { PUBLISH_FLAGS, publish } from "./commands/publish.js";
import { PULL_FLAGS, pull } from "./commands/pull.js";
import {
  CONTENT_FLAGS,
  content,
  DIFF_FLAGS,
  diff,
  GET_FLAGS,
  get,
  LIST_FLAGS,
  list,
  READ_FLAGS,
  RESOLVE_FLAGS,
  read,
  resolveCommand,
  VERSIONS_FLAGS,
  versions,
} from "./commands/read.js";
import { REVIEW_FLAGS, review } from "./commands/review.js";
import { RELATED_FLAGS, related, SEARCH_FLAGS, search } from "./commands/search.js";
import { SERVER_FLAGS, server } from "./commands/server.js";
import { SETUP_FLAGS, setup } from "./commands/setup.js";
import { SHARE_LINK_FLAGS, shareLink } from "./commands/share-link.js";
import { SPACE_FLAGS, space } from "./commands/space.js";
import {
  SUBSCRIBE_FLAGS,
  subscribe,
  UNSUBSCRIBE_FLAGS,
  unsubscribe,
} from "./commands/subscribe.js";
import { TOKEN_FLAGS, token } from "./commands/token.js";
import { type Ctx, FailedWithReport, type Io, type Output } from "./context.js";
import { COMMAND_HELP, MAIN_HELP } from "./help.js";
import { renderError } from "./output.js";
import { resolvePaths } from "./paths.js";

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

type Command = (ctx: Ctx, args: ReturnType<typeof parseArgs>) => Promise<Output>;

export const COMMANDS: Record<string, { flags: FlagSpec; run: Command }> = {
  login: { flags: LOGIN_FLAGS, run: login },
  logout: { flags: LOGOUT_FLAGS, run: logout },
  whoami: { flags: WHOAMI_FLAGS, run: whoami },
  token: { flags: TOKEN_FLAGS, run: token },
  profile: { flags: PROFILE_FLAGS, run: profile },
  password: { flags: PASSWORD_FLAGS, run: password },
  sessions: { flags: SESSIONS_FLAGS, run: sessions },
  invite: { flags: INVITE_FLAGS, run: invite },
  folder: { flags: FOLDER_FLAGS, run: folder },
  space: { flags: SPACE_FLAGS, run: space },
  comments: { flags: COMMENTS_FLAGS, run: comments },
  comment: { flags: COMMENT_FLAGS, run: comment },
  react: { flags: REACT_FLAGS, run: react },
  notifications: { flags: NOTIFICATIONS_FLAGS, run: notifications },
  watch: { flags: WATCH_FLAGS, run: watch },
  handoff: { flags: HANDOFF_FLAGS, run: handoff },
  review: { flags: REVIEW_FLAGS, run: review },
  subscribe: { flags: SUBSCRIBE_FLAGS, run: subscribe },
  unsubscribe: { flags: UNSUBSCRIBE_FLAGS, run: unsubscribe },
  publish: { flags: PUBLISH_FLAGS, run: publish },
  asset: { flags: ASSET_FLAGS, run: asset },
  pdf: { flags: PDF_FLAGS, run: pdf },
  pull: { flags: PULL_FLAGS, run: pull },
  get: { flags: GET_FLAGS, run: get },
  versions: { flags: VERSIONS_FLAGS, run: versions },
  resolve: { flags: RESOLVE_FLAGS, run: resolveCommand },
  read: { flags: READ_FLAGS, run: read },
  content: { flags: CONTENT_FLAGS, run: content },
  diff: { flags: DIFF_FLAGS, run: diff },
  list: { flags: LIST_FLAGS, run: list },
  related: { flags: RELATED_FLAGS, run: related },
  search: { flags: SEARCH_FLAGS, run: search },
  open: { flags: OPEN_FLAGS, run: open },
  share: { flags: SHARE_FLAGS, run: share },
  display: { flags: DISPLAY_FLAGS, run: display },
  link: { flags: LINK_FLAGS, run: link },
  grant: { flags: GRANT_FLAGS, run: grant },
  ungrant: { flags: UNGRANT_FLAGS, run: ungrant },
  "share-link": { flags: SHARE_LINK_FLAGS, run: shareLink },
  access: { flags: ACCESS_FLAGS, run: access },
  mv: { flags: MV_FLAGS, run: mv },
  delete: { flags: DELETE_FLAGS, run: deleteCommand },
  restore: { flags: RESTORE_FLAGS, run: restore },
  hook: { flags: HOOK_FLAGS, run: hook },
  setup: { flags: SETUP_FLAGS, run: setup },
  mcp: { flags: MCP_FLAGS, run: mcp },
  server: { flags: SERVER_FLAGS, run: server },
};

export function defaultIo(): Io {
  return {
    env: process.env,
    cwd: process.cwd(),
    home: homedir(),
    hostname: hostname(),
    platform: process.platform,
    fetch: (input, init) => fetch(input, init),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
    readStdin: async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
      return Buffer.concat(chunks).toString("utf8");
    },
    stdinLines: () =>
      createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY }),
    log: (line) => process.stderr.write(`${line}\n`),
    ...(process.stdin.isTTY ? { promptSecret, confirm } : {}),
    openUrl: () => {},
    stdoutIsTTY: process.stdout.isTTY === true,
    print: (text) => process.stdout.write(text),
    waitForShutdown: () =>
      new Promise((resolve) => {
        const stop = (signal: string) => {
          process.off("SIGINT", stop);
          process.off("SIGTERM", stop);
          resolve(signal);
        };
        process.on("SIGINT", stop);
        process.on("SIGTERM", stop);
      }),
  };
}

/** Runs the CLI with injected I/O, so tests call it directly and assert on the result. */
export async function run(argv: string[], io: Io = defaultIo()): Promise<RunResult> {
  const json = argv.includes("--json") || io.env.AWIKI_JSON === "1";
  const first = argv[0];

  if (first === undefined || first === "-h" || first === "--help" || first === "help") {
    const topic = first === "help" ? argv[1] : undefined;
    return { code: 0, stdout: (topic && COMMAND_HELP[topic]) || MAIN_HELP, stderr: "" };
  }
  if (first === "-v" || first === "--version") {
    return {
      code: 0,
      stdout: json ? `${JSON.stringify({ version: VERSION })}\n` : `${VERSION}\n`,
      stderr: "",
    };
  }

  const command = COMMANDS[first];
  try {
    if (!command) {
      throw new AwikiError("invalid_argument", `Unknown command: ${first}`, {
        hint: "Run `awiki --help` to see available commands.",
        next: ["awiki --help"],
      });
    }
    const args = parseArgs(argv.slice(1), command.flags, first);
    if (args.flags.get("help") === true) {
      return { code: 0, stdout: COMMAND_HELP[first] ?? MAIN_HELP, stderr: "" };
    }
    const ctx: Ctx = { io, paths: resolvePaths(io.env, io.home, io.platform), json };
    const out = await command.run(ctx, args);
    return { code: out.code ?? 0, stdout: out.stdout, stderr: "" };
  } catch (err) {
    if (err instanceof FailedWithReport) {
      const { stderr, code } = renderError(err.error, json);
      return { code, stdout: err.stdout, stderr };
    }
    const { stderr, code } = renderError(err, json);
    return { code, stdout: "", stderr };
  }
}

/** Reads one line from the terminal without echoing it (passwords). */
function promptSecret(label: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    process.stderr.write(label);
    let value = "";
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    const done = (err?: Error) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off("data", onData);
      process.stderr.write("\n");
      if (err) reject(err);
      else resolve(value);
    };
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") return done();
        if (ch === "\u0003") return done(new AwikiError("invalid_argument", "Cancelled."));
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else value += ch;
      }
    };
    stdin.on("data", onData);
  });
}

/** Asks a yes/no question on the terminal; anything but y/yes is no. */
async function confirm(question: string): Promise<boolean> {
  const { createInterface } = await import("node:readline/promises");
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim());
  } finally {
    rl.close();
  }
}
