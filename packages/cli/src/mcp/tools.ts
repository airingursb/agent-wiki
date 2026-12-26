/**
 * The MCP tools (§17.3): each is one CLI command, run in this process with
 * `--json`, so both give the same results, errors and exit rules. Descriptions
 * and parameters come from the command's help text and flag table; a test
 * checks that every flag is either offered here or left out on purpose.
 */
import { AwikiError } from "@awiki/core";
import type { FlagSpec } from "../args.js";
import { COMMAND_HELP } from "../help.js";

export interface ToolDef {
  name: string;
  title: string;
  command: string;
  /** Said before the command's own help. */
  about: string;
  /** Words that always come first, like `done` in `awiki handoff done`. */
  positionals?: { name: string; about: string; required?: boolean; enum?: string[] }[];
  /** Flags always passed. */
  always?: string[];
  /** Flags given as another parameter name. */
  rename?: Record<string, string>;
  required?: string[];
  /** Flags that make no sense here, with the reason. */
  omit?: Record<string, string>;
  /** Parameters whose text goes in on stdin. */
  stdin?: { name: string; about: string };
  annotations: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
  };
}

const PAGE = {
  name: "page",
  about:
    "A page id (pg_…), an awiki://space/slug address, a /p/<id> URL, or the path of a local file published or pulled before.",
  required: true,
};
const READ = { readOnlyHint: true } as const;

export const TOOLS: ToolDef[] = [
  {
    name: "publish_page",
    title: "Publish a page",
    command: "publish",
    about:
      "Publishes a page people can read, share and comment on. Give `file` (best: publishing the same file again updates its page) or `content`. New pages are private to the user; the link is page.url in the result. After a conflict, use `force` only if the user says to.",
    positionals: [
      {
        name: "file",
        about:
          "Path of the HTML or Markdown file, or with `app` the built directory. Use an absolute path.",
      },
    ],
    stdin: {
      name: "content",
      about: "The page's HTML or Markdown, instead of `file`. Say `kind: md` for Markdown.",
    },
    omit: { stdin: "`content` does this" },
    annotations: { destructiveHint: false },
  },
  {
    name: "get_page",
    title: "Get a page's details",
    command: "get",
    about: "",
    positionals: [PAGE],
    annotations: READ,
  },
  {
    name: "read_page",
    title: "Read a page",
    command: "read",
    about: "",
    positionals: [PAGE],
    annotations: READ,
  },
  {
    name: "list_pages",
    title: "List pages",
    command: "list",
    about: "",
    rename: { q: "query" },
    annotations: READ,
  },
  {
    name: "search_pages",
    title: "Search pages",
    command: "search",
    about: "",
    positionals: [{ name: "query", about: "Words the page must contain.", required: true }],
    annotations: READ,
  },
  {
    name: "related_pages",
    title: "Find related pages",
    command: "related",
    about: "",
    positionals: [PAGE],
    annotations: READ,
  },
  {
    name: "list_comments",
    title: "List a page's comments",
    command: "comments",
    about: "",
    positionals: [PAGE],
    omit: { open: "`state` does this" },
    annotations: READ,
  },
  {
    name: "add_comment",
    title: "Comment or reply",
    command: "comment",
    about: "",
    positionals: [PAGE],
    required: ["body"],
    omit: {
      delete: "not offered",
      resolve: "resolve_thread does this",
      reopen: "resolve_thread does this",
    },
    annotations: { destructiveHint: false },
  },
  {
    name: "resolve_thread",
    title: "Resolve a comment thread",
    command: "comment",
    about: "Marks a comment thread as resolved, or opens it again.",
    rename: { resolve: "thread" },
    required: ["thread"],
    omit: {
      body: "add_comment does this",
      quote: "add_comment does this",
      element: "add_comment does this",
      parent: "add_comment does this",
      version: "add_comment does this",
      handoff: "add_comment does this",
      password: "add_comment does this",
      delete: "not offered",
      reopen: "not offered",
    },
    annotations: { destructiveHint: false, idempotentHint: true },
  },
  {
    name: "watch_handoffs",
    title: "Wait for a comment handed to you",
    command: "watch",
    about: "Returns after the first one; `handoff` is null when nothing arrived.",
    always: ["--once"],
    omit: { once: "always on" },
    annotations: { destructiveHint: false },
  },
  {
    name: "update_handoff",
    title: "Report on a handoff",
    command: "handoff",
    about: "",
    positionals: [
      {
        name: "action",
        about: "What to report.",
        required: true,
        enum: ["claim", "working", "done", "failed"],
      },
      { name: "handoff", about: "The handoff's id (ho_…).", required: true },
    ],
    omit: {
      state: "for ls",
      role: "for ls",
      page: "for ls",
      limit: "for ls",
      cursor: "for ls",
    },
    annotations: { destructiveHint: false },
  },
  {
    name: "share_page",
    title: "Change who can open a page",
    command: "share",
    about: "Ask the user before opening a page to more people than they named.",
    positionals: [PAGE],
    annotations: { destructiveHint: true, idempotentHint: true },
  },
  {
    name: "grant_access",
    title: "Give one person access",
    command: "grant",
    about: "Ask the user before giving access to anyone they didn't name.",
    positionals: [
      PAGE,
      { name: "user", about: "Their handle, like alice or @alice.", required: true },
    ],
    required: ["scope"],
    annotations: { destructiveHint: false, idempotentHint: true },
  },
];

/** What each option does where the command's help only names it in the usage line. */
const FLAG_ABOUT: Record<string, string> = {
  version: "An older version: its number, or its id (v_…). Default: the live one.",
  cursor: "`next_cursor` of the page of results before.",
  limit: "How many to return.",
  space: "Only pages in this space.",
  kind: "Only pages of this kind.",
  mine: "Only the user's own pages.",
  owner: "Only pages of this person (handle).",
  state: "Which threads: open, resolved or all.",
  password: "For password-protected pages.",
  body: "The comment, in Markdown, up to 10,000 characters.",
  quote: "Text on the page the comment is about.",
  element: "CSS selector of the element it is about, whose last part starts with a tag name.",
  thread: "The thread's id (cm_…).",
  scope: "read or edit.",
};

const ENUMS: Record<string, string[]> = {
  "list_comments.state": ["open", "resolved", "all"],
  "list_pages.kind": ["html", "md", "slides", "app"],
  "search_pages.kind": ["html", "md", "slides", "app"],
  "publish_page.kind": ["html", "md", "slides"],
  "publish_page.visibility": ["private", "internal", "public"],
  "share_page.visibility": ["private", "password", "internal", "public"],
  "share_page.link": ["read", "edit"],
  "grant_access.scope": ["read", "edit"],
};

const NUMBERS = new Set(["limit", "timeout"]);

interface Help {
  /** The prose, without the usage lines, the options and the examples. */
  prose: string;
  options: Map<string, string>;
}

/** `  --title <text>   Page title`, `  --link <rel>=<url> …`, `  --link read|edit …`, `  --open  …`. */
const OPTION =
  /^ {2}--([a-z-]+)(?: (?:"?<[^>]+>"?(?:=<[^>]+>)?|[a-z]+\|[a-z|]+))?(?: {2,}| (?=[A-Z]))(\S.*)$/;

/** Splits a command's help text into prose and what each option does. */
export function parseHelp(text: string): Help {
  const options = new Map<string, string>();
  const prose: string[] = [];
  let skipping = true; // the usage lines
  let option: string | null = null;
  for (const line of text.split("\n")) {
    if (/^(Usage|Examples):/.test(line)) {
      skipping = true;
      option = null;
      continue;
    }
    if (line.trim() === "") {
      skipping = false;
      option = null;
      prose.push("");
      continue;
    }
    const m = OPTION.exec(line);
    if (m) {
      option = m[1] as string;
      options.set(option, m[2] as string);
    } else if (option && /^ {4,}/.test(line)) {
      options.set(option, `${options.get(option)} ${line.trim()}`);
    } else if (!skipping && !/^Options:$/.test(line)) {
      option = null;
      prose.push(line);
    }
  }
  return {
    prose: prose
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim(),
    options,
  };
}

const paramName = (def: ToolDef, flag: string) => def.rename?.[flag] ?? flag.replaceAll("-", "_");

export interface Tool {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: Record<string, unknown>;
}

export function toolList(flagsOf: (command: string) => FlagSpec): Tool[] {
  return TOOLS.map((def) => {
    const help = parseHelp(COMMAND_HELP[def.command] ?? "");
    const properties: Record<string, unknown> = {};
    for (const p of def.positionals ?? [])
      properties[p.name] = {
        type: "string",
        description: p.about,
        ...(p.enum ? { enum: p.enum } : {}),
      };
    if (def.stdin) properties[def.stdin.name] = { type: "string", description: def.stdin.about };
    for (const [flag, type] of Object.entries(flagsOf(def.command))) {
      if (def.omit && flag in def.omit) continue;
      const name = paramName(def, flag);
      const values = ENUMS[`${def.name}.${name}`];
      const description = help.options.get(flag) ?? FLAG_ABOUT[name] ?? "";
      properties[name] = {
        ...(type === "boolean"
          ? { type: "boolean" }
          : type === "list"
            ? { type: "array", items: { type: "string" } }
            : NUMBERS.has(flag)
              ? { type: "integer", minimum: 0 }
              : { type: "string" }),
        ...(values ? { enum: values } : {}),
        description,
      };
    }
    const required = [
      ...(def.positionals ?? []).filter((p) => p.required).map((p) => p.name),
      ...(def.required ?? []),
    ];
    return {
      name: def.name,
      title: def.title,
      description: [def.about, help.prose].filter(Boolean).join("\n\n"),
      inputSchema: {
        type: "object",
        properties,
        ...(required.length ? { required } : {}),
        additionalProperties: false,
      },
      annotations: { title: def.title, openWorldHint: false, ...def.annotations },
    };
  });
}

function invalid(message: string, field: string): AwikiError {
  return new AwikiError("invalid_argument", message, { details: { field, reason: "invalid" } });
}

/** A tool call as the command line it stands for. */
export function commandLine(
  def: ToolDef,
  flags: FlagSpec,
  input: Record<string, unknown>,
): { argv: string[]; stdin: string } {
  const left = new Map(Object.entries(input).filter(([, v]) => v !== undefined && v !== null));
  const take = (name: string) => {
    const v = left.get(name);
    left.delete(name);
    return v;
  };
  const text = (name: string, v: unknown): string => {
    if (typeof v === "string") return v;
    if (typeof v === "number" && Number.isFinite(v)) return String(v);
    throw invalid(`\`${name}\` must be a string.`, name);
  };
  const words: string[] = [];
  for (const p of def.positionals ?? []) {
    const v = take(p.name);
    if (v === undefined) {
      if (p.required) throw invalid(`\`${p.name}\` is required.`, p.name);
      continue;
    }
    const word = text(p.name, v);
    if (p.enum && !p.enum.includes(word))
      throw invalid(`\`${p.name}\` must be one of ${p.enum.join(", ")}.`, p.name);
    words.push(word);
  }
  const options = [...(def.always ?? [])];
  let stdin = "";
  if (def.stdin) {
    const v = take(def.stdin.name);
    if (v !== undefined) {
      stdin = text(def.stdin.name, v);
      options.push("--stdin");
    }
  }
  for (const [flag, type] of Object.entries(flags)) {
    if (def.omit && flag in def.omit) continue;
    const name = paramName(def, flag);
    const v = take(name);
    if (v === undefined) {
      if (def.required?.includes(name)) throw invalid(`\`${name}\` is required.`, name);
      continue;
    }
    if (type === "boolean") {
      if (typeof v !== "boolean") throw invalid(`\`${name}\` must be true or false.`, name);
      if (v) options.push(`--${flag}`);
    } else {
      const values = type === "list" ? v : [v];
      if (!Array.isArray(values)) throw invalid(`\`${name}\` must be a list of strings.`, name);
      // `--flag=value`, so a value that starts with `--` stays a value.
      for (const one of values) options.push(`--${flag}=${text(name, one)}`);
    }
  }
  const unknown = [...left.keys()][0];
  if (unknown !== undefined)
    throw invalid(
      `${def.name} has no parameter \`${unknown.slice(0, 100)}\`.`,
      unknown.slice(0, 100),
    );
  // Positionals after `--`: one that starts with `-` is not an option.
  return { argv: [def.command, ...options, "--json", "--", ...words], stdin };
}
