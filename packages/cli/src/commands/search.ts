/** `awiki search` and `awiki related` (§13.3, §13.4). Titles, headings and snippets are page text: untrusted (hard rule 8). */
import { AwikiError, untrustedField, wrapUntrusted } from "@awiki/core";
import type { Page, VersionRef } from "../api-types.js";
import { boolFlag, type ParsedArgs, stringFlag } from "../args.js";
import { type Ctx, clientFor, emit, type Output, serverFor } from "../context.js";
import { pageOut } from "../marked.js";
import { resolvePage } from "../target.js";
import { folderSpace, resolveFolder } from "./folder.js";

export const SEARCH_FLAGS = {
  space: "string",
  folder: "string",
  kind: "string",
  mine: "boolean",
  owner: "string",
  limit: "string",
} as const;

interface Hit {
  page: Page;
  version: VersionRef;
  heading: string | null;
  snippet: { text: string; highlights: [number, number][] } | null;
}
interface Group {
  items: Hit[];
  more: boolean;
}
interface Result {
  query: string;
  title: Group;
  body: Group;
  semantic: Group | null;
}

/** `--limit` for lists that end at 50. */
export function limitFlag(args: ParsedArgs): number | undefined {
  const raw = stringFlag(args, "limit");
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 50) {
    throw new AwikiError("invalid_argument", "--limit must be a whole number from 1 to 50.", {
      details: { field: "limit", reason: "invalid" },
    });
  }
  return n;
}

const hitOut = (h: Hit) => {
  const source = `${h.page.address}@${h.version.number}`;
  return {
    page: pageOut(h.page),
    version: h.version,
    heading: h.heading === null ? null : untrustedField(h.heading, `${source} heading`),
    snippet: h.snippet && {
      ...untrustedField(h.snippet.text, source),
      highlights: h.snippet.highlights,
    },
  };
};
const groupOut = (g: Group) => ({ items: g.items.map(hitOut), more: g.more });

export async function search(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const query = args.positionals.join(" ").trim();
  if (!query) {
    throw new AwikiError("invalid_argument", "Say what to search for.", {
      next: ['awiki search "p99 latency" --json'],
      details: { field: "query", reason: "missing" },
    });
  }
  if (boolFlag(args, "mine") && stringFlag(args, "owner") !== undefined) {
    throw new AwikiError("invalid_argument", "Pass --mine or --owner, not both.", {
      details: { field: "owner", reason: "conflict" },
    });
  }
  const limit = limitFlag(args);
  const { server } = await serverFor(ctx, stringFlag(args, "server"));
  const client = await clientFor(ctx, server);
  const path = stringFlag(args, "folder");
  const space = stringFlag(args, "space");
  const folder = path
    ? (await resolveFolder(client, await folderSpace(client, space), path)).folder.id
    : undefined;
  const res = await client.request<Result>("GET", "/search", {
    query: {
      q: query,
      space,
      folder,
      kind: stringFlag(args, "kind"),
      owner: boolFlag(args, "mine") ? "me" : stringFlag(args, "owner"),
      limit,
    },
  });
  const r = res.body;
  const lines: string[] = [];
  const show = (name: string, g: Group | null) => {
    if (!g?.items.length) return;
    lines.push(`${name}${g.more ? " (more match; narrow the search or raise --limit)" : ""}:`);
    for (const h of g.items) {
      lines.push(`  ${h.page.id}  ${h.page.address}@${h.version.number}  ${h.page.title}`);
      if (h.heading) lines.push(`    § ${h.heading}`);
      if (h.snippet) lines.push(`    ${h.snippet.text}`);
    }
  };
  show("Titles", r.title);
  show("In pages", r.body);
  show("Similar", r.semantic);
  return emit(
    ctx,
    {
      query: r.query,
      title: groupOut(r.title),
      body: groupOut(r.body),
      semantic: r.semantic && groupOut(r.semantic),
    },
    lines.length ? wrapUntrusted(lines.join("\n"), "search results") : "No pages match.",
  );
}

export const RELATED_FLAGS = { limit: "string" } as const;

interface Related {
  page: Page;
  score: number;
  reasons: { type: string; detail: string }[];
}

export async function related(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const limit = limitFlag(args);
  const t = await resolvePage(ctx, args.positionals[0], stringFlag(args, "server"));
  const { items } = (
    await t.client.request<{ items: Related[] }>("GET", `/pages/${t.page}/related`, {
      query: { limit },
    })
  ).body;
  const lines = items.flatMap((r) => [
    `${r.score.toFixed(2)}  ${r.page.id}  ${r.page.address}  ${r.page.title}`,
    `      ${r.reasons.map((x) => `${x.type.replace("_", " ")}: ${x.detail}`).join("; ")}`,
  ]);
  return emit(
    ctx,
    {
      page: t.page,
      items: items.map((r) => ({
        page: pageOut(r.page),
        score: r.score,
        reasons: r.reasons.map((x) => ({
          type: x.type,
          detail: untrustedField(x.detail, `${r.page.address} ${x.type}`),
        })),
      })),
    },
    lines.length
      ? wrapUntrusted(lines.join("\n"), `pages related to ${t.page}`)
      : "No related pages.",
  );
}
