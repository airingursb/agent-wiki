/** `awiki link` and `publish --link` (§15.6): a page's links to outside work. */
import { AwikiError, linkUrl, parsePageLinks, wrapUntrusted } from "@awiki/core";
import type { Page, PageLink } from "../api-types.js";
import { boolFlag, listFlag, type ParsedArgs, stringFlag } from "../args.js";
import type { ApiClient } from "../client.js";
import { type Ctx, emit, type Output } from "../context.js";
import { linksOut, pageOut } from "../marked.js";
import { resolvePage } from "../target.js";

export const LINK_FLAGS = { add: "list", remove: "list", clear: "boolean" } as const;

/** `issue=https://…` → `{ rel, url }`, checked as the server does. */
export function parseLinks(raw: readonly string[]): PageLink[] {
  return parsePageLinks(
    raw.map((l) => {
      const eq = l.indexOf("=");
      if (eq < 1 || /^https?:/i.test(l)) {
        throw new AwikiError("invalid_argument", `"${l}" is not <rel>=<url>.`, {
          hint: "Say what the link is, like issue=https://github.com/acme/app/issues/12.",
          details: { field: "link", reason: "pattern" },
        });
      }
      return { rel: l.slice(0, eq), url: l.slice(eq + 1) };
    }),
  );
}

async function save(client: ApiClient, page: string, links: PageLink[]): Promise<Page> {
  return (
    await client.request<Page>("PATCH", `/pages/${page}`, { body: { links }, idempotent: true })
  ).body;
}

/** Adds links to a page's own; a URL it already has gets the new `rel`. Sends nothing if all are there. */
export async function addLinks(client: ApiClient, page: Page, add: PageLink[]): Promise<Page> {
  const links = parsePageLinks([...page.links, ...add]);
  return JSON.stringify(links) === JSON.stringify(page.links) ? page : save(client, page.id, links);
}

export const linksText = (page: Page) =>
  wrapUntrusted(page.links.map((l) => `${l.rel}  ${l.url}`).join("\n"), `${page.address} links`);

export async function link(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const add = parseLinks(listFlag(args, "add"));
  const remove = listFlag(args, "remove").map(linkUrl);
  const clear = boolFlag(args, "clear");
  const t = await resolvePage(ctx, args.positionals[0], stringFlag(args, "server"));
  let { page } = (await t.client.request<{ page: Page }>("GET", `/pages/${t.page}`)).body;
  if (clear || remove.length || add.length) {
    const kept = clear ? [] : page.links.filter((l) => !remove.includes(l.url));
    page = await save(t.client, t.page, parsePageLinks([...kept, ...add]));
  }
  return emit(
    ctx,
    { page: pageOut(page), links: linksOut(page.links, page.address) },
    page.links.length ? linksText(page) : "No links.",
  );
}
