/**
 * `awiki display` and `awiki open` (§8.5, §10.2, #90).
 *
 * `display` changes a page's reader chrome through `PATCH /pages/:id` with
 * `display` (needs edit access, no republish). `open` prints the reader URL
 * and opens it in the browser when stdout is a terminal; the reader asks for
 * the content pass itself (`POST /pages/:id/passes`).
 */
import { AwikiError } from "@awiki/core";
import type { Page } from "../api-types.js";
import { boolFlag, type ParsedArgs, stringFlag } from "../args.js";
import { type Ctx, emit, type Output } from "../context.js";
import { pageOut } from "../marked.js";
import { resolvePage } from "../target.js";

/** The settings and their values, as in §8.5 and `DisplayPatch` in the API. */
export const DISPLAY_SETTINGS = {
  header: ["full", "float", "none"],
  toc: ["auto", "on", "off"],
  comments: ["on", "readonly", "off"],
  present: ["auto", "on", "off"],
  meta: ["on", "off"],
} as const;
type Setting = keyof typeof DISPLAY_SETTINGS;
type Display = { [K in Setting]: (typeof DISPLAY_SETTINGS)[K][number] };

export const DISPLAY_DEFAULTS: Display = {
  header: "full",
  toc: "auto",
  comments: "on",
  present: "auto",
  meta: "on",
};
const SETTINGS = Object.keys(DISPLAY_SETTINGS) as Setting[];

export const DISPLAY_FLAGS = {
  header: "string",
  toc: "string",
  comments: "string",
  present: "string",
  meta: "string",
  reset: "boolean",
} as const;

export async function display(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  // --reset puts every setting back to its default; flags given with it still win.
  const patch: Partial<Record<Setting, string>> = boolFlag(args, "reset")
    ? { ...DISPLAY_DEFAULTS }
    : {};
  for (const key of SETTINGS) {
    const value = stringFlag(args, key);
    if (value === undefined) continue;
    const allowed: readonly string[] = DISPLAY_SETTINGS[key];
    if (!allowed.includes(value)) {
      throw new AwikiError("invalid_argument", `--${key} must be one of ${allowed.join(", ")}.`, {
        details: { field: key, reason: "invalid" },
      });
    }
    patch[key] = value;
  }
  if (Object.keys(patch).length === 0) {
    throw new AwikiError("invalid_argument", "Nothing to change.", {
      hint: "Pass --header, --toc, --comments, --present, --meta or --reset. See `awiki display --help`.",
      details: { field: "display", reason: "missing" },
    });
  }
  const t = await resolvePage(ctx, args.positionals[0], stringFlag(args, "server"));
  const res = await t.client.request<Page & { display: Display }>("PATCH", `/pages/${t.page}`, {
    body: { display: patch },
    idempotent: true,
  });
  const p = res.body;
  const human = `${p.address}  ${SETTINGS.map((k) => `${k}=${p.display[k]}`).join("  ")}`;
  return emit(ctx, { page: pageOut(p), display: p.display }, human);
}

export const OPEN_FLAGS = { print: "boolean" } as const;

export async function open(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const t = await resolvePage(ctx, args.positionals[0], stringFlag(args, "server"));
  // Reading the page checks access and gives its canonical reader URL.
  const { page } = (await t.client.request<{ page: Page }>("GET", `/pages/${t.page}`)).body;
  const v = t.version;
  const url = v ? `${page.url}@${"number" in v ? `v${v.number}` : v.id}` : page.url;
  const opened = !boolFlag(args, "print") && ctx.io.stdoutIsTTY;
  if (opened) ctx.io.openUrl(url);
  return emit(ctx, { page: page.id, url, opened }, url);
}
