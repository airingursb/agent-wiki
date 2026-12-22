/**
 * `awiki folder` (D31): folders by path ("Reports/Q4"), never by id. The API
 * takes ids; paths are resolved through `GET /spaces/{space}/folders`.
 */
import { AwikiError, wrapUntrusted } from "@awiki/core";
import type { List, Page } from "../api-types.js";
import { boolFlag, type ParsedArgs, stringFlag } from "../args.js";
import type { ApiClient } from "../client.js";
import { type Ctx, clientFor, emit, type Output, serverFor } from "../context.js";
import { notSignedIn } from "../credentials.js";
import { folderOut, pageOut } from "../marked.js";
import { resolvePage } from "../target.js";

export const FOLDER_FLAGS = { space: "string", yes: "boolean" } as const;

export interface Folder {
  id: string;
  space: { id: string; name: string };
  parent_id: string | null;
  name: string;
  path: string;
  depth: number;
}

/** `a//b/` → ["a", "b"]; names are trimmed like the server does. */
export function splitPath(raw: string): string[] {
  const parts = raw
    .split("/")
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new AwikiError("invalid_argument", "Give a folder path, like Reports/Q4.");
  }
  if (parts.length > 3) {
    throw new AwikiError("invalid_argument", "Folders nest at most 3 levels.", {
      details: { reason: "too_deep" },
    });
  }
  return parts;
}

/** The space to work in: --space, or the caller's personal space. */
export async function folderSpace(client: ApiClient, flag: string | undefined): Promise<string> {
  if (flag) return flag;
  const me = await client.request<{ personal_space?: { name: string } }>("GET", "/me");
  const name = me.body.personal_space?.name;
  if (!name) throw new AwikiError("unauthenticated", "Sign in to use folders.");
  return name;
}

export async function listAllFolders(client: ApiClient, space: string): Promise<Folder[]> {
  const out: Folder[] = [];
  let cursor: string | undefined;
  do {
    const res = await client.request<List<Folder>>(
      "GET",
      `/spaces/${encodeURIComponent(space)}/folders`,
      { query: { limit: 200, cursor } },
    );
    out.push(...res.body.items);
    cursor = res.body.next_cursor ?? undefined;
  } while (cursor);
  return out;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The folder at `path` in `space`; with `create`, makes missing ones (`mkdir -p`). */
export async function resolveFolder(
  client: ApiClient,
  space: string,
  path: string,
  o: { create?: boolean } = {},
): Promise<{ folder: Folder; created: Folder[] }> {
  const parts = splitPath(path);
  const all = await listAllFolders(client, space);
  const created: Folder[] = [];
  let pid: string | null = null;
  let found: Folder | undefined;
  for (const name of parts) {
    const parentId: string | null = pid;
    found = all.find((f) => f.parent_id === parentId && same(f.name, name));
    if (!found) {
      if (!o.create) {
        throw new AwikiError("not_found", `No folder "${parts.join("/")}" in ${space}.`, {
          hint: "List folders with `awiki folder ls`, or create it with `awiki folder mkdir`.",
          next: [`awiki folder mkdir "${parts.join("/")}" --space ${space}`],
        });
      }
      const res: { body: Folder } = await client.request<Folder>(
        "POST",
        `/spaces/${encodeURIComponent(space)}/folders`,
        { body: { name, parent_id: parentId }, idempotent: true },
      );
      const made: Folder = res.body;
      all.push(made);
      created.push(made);
      found = made;
    }
    pid = found.id;
  }
  return { folder: found as Folder, created };
}

function tree(all: Folder[]): string {
  return all.map((f) => `${"  ".repeat(f.depth - 1)}${f.name}/`).join("\n");
}

/** `awiki folder ls|mkdir|add|remove|mv|rm`. */
export async function folder(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const [sub, path, ...rest] = args.positionals;
  const { server } = await serverFor(ctx, stringFlag(args, "server"));
  const client = await clientFor(ctx, server);
  if (!client.hasToken) throw notSignedIn(server);
  const space = await folderSpace(client, stringFlag(args, "space"));
  const needPath = () => {
    if (!path) {
      throw new AwikiError("invalid_argument", `\`awiki folder ${sub}\` needs a folder path.`, {
        next: ["awiki folder --help"],
      });
    }
    return path;
  };

  if (sub === undefined || sub === "ls" || sub === "list") {
    if (!path) {
      const all = await listAllFolders(client, space);
      return emit(
        ctx,
        { space, items: all.map(folderOut) },
        all.length ? wrapUntrusted(tree(all), `${space} folders`) : `No folders in ${space}.`,
      );
    }
    const { folder: f } = await resolveFolder(client, space, path);
    const pages = await client.request<List<Page>>("GET", "/pages", {
      query: { folder: f.id, limit: 200 },
    });
    const all = await listAllFolders(client, space);
    const subfolders = all.filter((x) => x.parent_id === f.id);
    const lines = [
      ...subfolders.map((x) => `${x.name}/`),
      ...pages.body.items.map((p) => `${p.id}  ${p.title}`),
    ];
    return emit(
      ctx,
      {
        folder: folderOut(f),
        folders: subfolders.map(folderOut),
        items: pages.body.items.map(pageOut),
        next_cursor: pages.body.next_cursor,
      },
      lines.length ? wrapUntrusted(lines.join("\n"), `${f.path} listing`) : `${path} is empty.`,
    );
  }

  if (sub === "mkdir") {
    const { folder: f, created } = await resolveFolder(client, space, needPath(), { create: true });
    return emit(
      ctx,
      { folder: folderOut(f), created: created.map((x) => x.path) },
      created.length ? `Created ${f.path} in ${space}.` : `${f.path} already exists.`,
    );
  }

  if (sub === "add" || sub === "remove") {
    const { folder: f } = await resolveFolder(client, space, needPath());
    if (rest.length === 0) {
      throw new AwikiError("invalid_argument", "Name at least one page.", {
        next: [`awiki folder ${sub} "${f.path}" <page>…`],
      });
    }
    const pages: string[] = [];
    for (const ref of rest) {
      const t = await resolvePage(ctx, ref, stringFlag(args, "server"));
      await client.request(
        sub === "add" ? "PUT" : "DELETE",
        `/folders/${f.id}/pages/${encodeURIComponent(t.page)}`,
      );
      pages.push(t.page);
    }
    return emit(
      ctx,
      { folder: folderOut(f), [sub === "add" ? "added" : "removed"]: pages },
      `${sub === "add" ? "Added" : "Removed"} ${pages.length} page(s) ${sub === "add" ? "to" : "from"} ${f.path}.`,
    );
  }

  if (sub === "mv") {
    const to = rest[0];
    if (!path || !to) {
      throw new AwikiError("invalid_argument", "Give the folder and where it goes.", {
        next: ['awiki folder mv "Old/Name" "New/Place"'],
      });
    }
    const { folder: f } = await resolveFolder(client, space, path);
    const parts = splitPath(to);
    const name = parts.pop() as string;
    const parent = parts.length
      ? (await resolveFolder(client, space, parts.join("/"))).folder
      : null;
    const res = await client.request<Folder>("PATCH", `/folders/${f.id}`, {
      body: { name, parent_id: parent?.id ?? null },
    });
    return emit(ctx, folderOut(res.body), `Moved ${f.path} to ${res.body.path}.`);
  }

  if (sub === "rm") {
    const { folder: f } = await resolveFolder(client, space, needPath());
    if (!boolFlag(args, "yes")) {
      const all = await listAllFolders(client, space);
      const pages = await client.request<List<Page>>("GET", "/pages", {
        query: { folder: f.id, limit: 1 },
      });
      const empty = pages.body.items.length === 0 && !all.some((x) => x.parent_id === f.id);
      if (!empty) {
        const ok = ctx.io.confirm
          ? await ctx.io.confirm(`${f.path} isn't empty. Delete it and its subfolders? Pages stay.`)
          : false;
        if (!ok) {
          throw new AwikiError("invalid_argument", `${f.path} isn't empty.`, {
            hint: "Deleting a folder removes its subfolders and listings; pages stay. Pass --yes.",
            next: [`awiki folder rm "${f.path}" --yes`],
            details: { field: "yes", reason: "missing" },
          });
        }
      }
    }
    await client.request("DELETE", `/folders/${f.id}`);
    return emit(ctx, { deleted: f.path, space }, `Deleted ${f.path}. Its pages are untouched.`);
  }

  throw new AwikiError("invalid_argument", `Unknown folder command "${sub}".`, {
    next: ["awiki folder --help"],
  });
}
