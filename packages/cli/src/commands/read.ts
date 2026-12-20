/**
 * Read-side commands (§10.2, #13): get, versions, resolve, read, content,
 * diff, list. Everything other people wrote (bodies, titles, notes) is
 * wrapped with `wrapUntrusted` in human output and marked with
 * `untrustedField` in JSON (hard rule 8, §10.6).
 */
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { AwikiError, untrustedField, wrapUntrusted } from "@awiki/core";
import type { List, Page, Version } from "../api-types.js";
import { boolFlag, type ParsedArgs, stringFlag } from "../args.js";
import { type Ctx, clientFor, emit, type Output, serverFor } from "../context.js";
import { bodyText, resolvePage, versionQuery } from "../target.js";

/** A page as the CLI prints it in JSON: the title marked as written by others. */
export function pageOut(p: Page) {
  return { ...p, title: untrustedField(p.title, `${p.address} title`) };
}

export function versionOut(v: Version, source: string) {
  return {
    ...v,
    title: untrustedField(v.title, `${source} title`),
    note: v.note === null ? null : untrustedField(v.note, `${source} note`),
  };
}

function positiveInt(raw: string | undefined, name: string, max: number): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > max) {
    throw new AwikiError("invalid_argument", `--${name} must be a whole number from 1 to ${max}.`, {
      details: { field: name, reason: "invalid" },
    });
  }
  return n;
}

// get ----------------------------------------------------------------------------

export const GET_FLAGS = { version: "string", password: "string" } as const;

export async function get(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const t = await resolvePage(
    ctx,
    args.positionals[0],
    stringFlag(args, "server"),
    stringFlag(args, "password"),
  );
  const res = await t.client.request<{ page: Page; version: Version }>("GET", `/pages/${t.page}`, {
    query: { version: versionQuery(t, stringFlag(args, "version")) },
  });
  const { page, version } = res.body;
  const human = [
    wrapUntrusted(page.title, `${page.address} title`),
    `${page.address}  v${version.number} of ${page.live.number}  ${page.kind}  ${page.visibility}`,
    page.url,
  ].join("\n");
  return emit(
    ctx,
    { page: pageOut(page), version: versionOut(version, `${page.address}@${version.number}`) },
    human,
  );
}

// versions -----------------------------------------------------------------------

export const VERSIONS_FLAGS = { limit: "string", cursor: "string" } as const;

export async function versions(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const t = await resolvePage(ctx, args.positionals[0], stringFlag(args, "server"));
  const res = await t.client.request<List<Version & { author?: { handle: string } }>>(
    "GET",
    `/pages/${t.page}/versions`,
    {
      query: {
        limit: positiveInt(stringFlag(args, "limit"), "limit", 200),
        cursor: stringFlag(args, "cursor"),
      },
    },
  );
  const { items, next_cursor } = res.body;
  const lines = items.map(
    (v) =>
      `v${v.number}  ${new Date(v.created_at).toISOString()}  ${v.author?.handle ?? ""}${v.forced ? "  (forced)" : ""}  ${v.title}${v.note ? `: ${v.note}` : ""}`,
  );
  const human =
    (lines.length ? wrapUntrusted(lines.join("\n"), `${t.page} versions`) : "No versions.") +
    (next_cursor ? `\nMore: awiki versions ${t.page} --cursor ${next_cursor}` : "");
  return emit(
    ctx,
    { items: items.map((v) => versionOut(v, `${t.page}@${v.number}`)), next_cursor },
    human,
  );
}

// resolve ------------------------------------------------------------------------

export const RESOLVE_FLAGS = {} as const;

export async function resolveCommand(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const ref = args.positionals[0];
  const t = await resolvePage(ctx, ref, stringFlag(args, "server"));
  // The server resolves ids, addresses and URLs itself and reports aliases; a file is its bound page.
  const res = await t.client.request<{
    page: Page;
    version: { id: string; number: number };
    via_alias: boolean;
  }>("GET", "/resolve", { query: { ref: t.file ? t.page : (ref as string) } });
  const { page, version } = res.body;
  const viaAlias = res.body.via_alias;
  const out = {
    page: pageOut(page),
    version,
    via_alias: viaAlias,
    server: t.server,
    file: t.file ? { path: t.file.key, bound_version: t.file.binding.version } : null,
  };
  const human = [
    `${page.id}  ${page.address}  v${version.number}${viaAlias ? "  (via an old address)" : ""}`,
    ...(t.file ? [`bound: ${t.file.key} at v${t.file.binding.version.number}`] : []),
    page.url,
  ].join("\n");
  return emit(ctx, out, human);
}

// read ---------------------------------------------------------------------------

export const READ_FLAGS = {
  version: "string",
  section: "string",
  data: "boolean",
  check: "boolean",
} as const;

interface Rendition {
  version: { id: string; number: number };
  title: string;
  markdown: string;
  data: unknown[];
  checks: unknown[];
  renderer: string;
}

export async function read(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const t = await resolvePage(ctx, args.positionals[0], stringFlag(args, "server"));
  const data = boolFlag(args, "data");
  const check = boolFlag(args, "check");
  if (data && check) {
    throw new AwikiError("invalid_argument", "Pass --data or --check, not both.", {
      details: { field: "data", reason: "conflict" },
    });
  }
  const res = await t.client.request<Rendition>("GET", `/pages/${t.page}/rendition`, {
    query: {
      version: versionQuery(t, stringFlag(args, "version")),
      section: stringFlag(args, "section"),
      format: data ? "data" : check ? "checks" : "full",
    },
  });
  const r = res.body;
  const source = `${t.page}@${r.version.number}`;
  // Data and checks keep their structure, but are marked as written by others like the text is.
  const marked = (items: unknown[], kind: string) => ({
    untrusted: true,
    source: `${source} ${kind}`,
    items,
  });
  const out = {
    page: t.page,
    version: r.version,
    title: untrustedField(r.title, `${source} title`),
    markdown: untrustedField(r.markdown, source),
    data: marked(r.data, "data"),
    checks: marked(r.checks, "checks"),
    renderer: r.renderer,
  };

  if (data || check) {
    const items = data ? r.data : r.checks;
    return emit(
      ctx,
      out,
      wrapUntrusted(JSON.stringify(items, null, 2), `${source} ${data ? "data" : "checks"}`),
    );
  }
  return emit(ctx, out, wrapUntrusted(r.markdown, source));
}

// content ------------------------------------------------------------------------

export const CONTENT_FLAGS = { version: "string", out: "string", raw: "boolean" } as const;

export async function content(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const t = await resolvePage(ctx, args.positionals[0], stringFlag(args, "server"));
  const res = await t.client.requestRaw("GET", `/pages/${t.page}/content`, {
    query: { version: versionQuery(t, stringFlag(args, "version")) },
  });
  const body = await bodyText(res);
  const version = {
    id: res.headers.get("x-awiki-version") ?? "",
    number: Number(res.headers.get("x-awiki-version-number") ?? "0"),
  };
  const source = `${t.page}@${version.number}`;
  const outPath = stringFlag(args, "out");
  if (outPath !== undefined) {
    const target = resolve(ctx.io.cwd, outPath);
    await writeFile(target, body);
    return emit(
      ctx,
      { page: t.page, version, out: target, size: Buffer.byteLength(body) },
      `wrote ${target} (v${version.number})`,
    );
  }
  if (ctx.json)
    return emit(ctx, { page: t.page, version, content: untrustedField(body, source) }, "");
  // --raw: the exact body, for piping into tools; otherwise wrapped (hard rule 8).
  if (boolFlag(args, "raw")) return { stdout: body };
  return { stdout: `${wrapUntrusted(body, source)}\n` };
}

// diff ---------------------------------------------------------------------------

export const DIFF_FLAGS = { from: "string", to: "string", rendered: "boolean" } as const;

export async function diff(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const t = await resolvePage(ctx, args.positionals[0], stringFlag(args, "server"));
  let from = stringFlag(args, "from");
  if (from === undefined) {
    // Default: the version a bound file is on, else the one before live.
    if (t.file) from = t.file.binding.version.id;
    else {
      const res = await t.client.request<{ page: Page }>("GET", `/pages/${t.page}`);
      const live = res.body.page.live.number;
      if (live < 2) {
        throw new AwikiError("invalid_argument", `${t.page} has only one version.`, {
          hint: "Pass --from and --to to compare two versions.",
          details: { field: "from", reason: "missing" },
        });
      }
      from = String(live - 1);
    }
  }
  const res = await t.client.request<{
    from: { id: string; number: number };
    to: { id: string; number: number };
    mode: string;
    identical: boolean;
    unified: string;
  }>("GET", `/pages/${t.page}/diff`, {
    query: {
      from,
      to: stringFlag(args, "to") ?? versionQuery(t, undefined),
      mode: boolFlag(args, "rendered") ? "markdown" : "text",
    },
  });
  const d = res.body;
  const source = `${t.page} v${d.from.number}..v${d.to.number}`;
  const human = d.identical
    ? `v${d.from.number} and v${d.to.number} are identical.`
    : wrapUntrusted(d.unified, source);
  return emit(ctx, { ...d, unified: untrustedField(d.unified, source) }, human);
}

// list ---------------------------------------------------------------------------

export const LIST_FLAGS = {
  space: "string",
  kind: "string",
  mine: "boolean",
  owner: "string",
  q: "string",
  shared: "boolean",
  trash: "boolean",
  limit: "string",
  cursor: "string",
} as const;

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export async function list(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const { server } = await serverFor(ctx, stringFlag(args, "server"));
  const client = await clientFor(ctx, server);
  if (boolFlag(args, "mine") && stringFlag(args, "owner") !== undefined) {
    throw new AwikiError("invalid_argument", "Pass --mine or --owner, not both.", {
      details: { field: "owner", reason: "conflict" },
    });
  }
  const shared = boolFlag(args, "shared");
  const trash = boolFlag(args, "trash");
  const res = await client.request<
    List<Page & { updated_at: number; deleted_at: number | null; purge_at?: number }>
  >("GET", "/pages", {
    query: {
      ...(shared ? { shared: "true" } : {}),
      ...(trash ? { trash: "true" } : {}),
      space: stringFlag(args, "space"),
      kind: stringFlag(args, "kind"),
      owner: boolFlag(args, "mine") ? "me" : stringFlag(args, "owner"),
      q: stringFlag(args, "q"),
      limit: positiveInt(stringFlag(args, "limit"), "limit", 200),
      cursor: stringFlag(args, "cursor"),
    },
  });
  const { items, next_cursor } = res.body;
  const lines = items.map((p) =>
    trash
      ? `${p.id}  ${p.address}  deleted ${day(p.deleted_at ?? 0)}  purged after ${day(p.purge_at ?? 0)}  ${p.title}`
      : `${p.id}  ${p.address}  v${p.live.number}  ${p.kind}  ${p.visibility}  ${p.title}`,
  );
  const more = `awiki list${shared ? " --shared" : ""}${trash ? " --trash" : ""} --cursor`;
  const empty = trash ? "Trash is empty." : shared ? "Nothing shared with you." : "No pages.";
  const human =
    (lines.length ? wrapUntrusted(lines.join("\n"), "page list") : empty) +
    (lines.length && trash ? "\nRestore one with: awiki restore <page>" : "") +
    (next_cursor ? `\nMore: ${more} ${next_cursor}` : "");
  return emit(ctx, { items: items.map(pageOut), next_cursor }, human);
}
