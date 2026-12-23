/** Which pages home shows, as API queries and as the commands agents use for the same. */
import type { PageKind, PageListQuery } from "../shell/api.js";

export type View =
  | { type: "all" }
  | { type: "mine" }
  | { type: "shared" }
  | { type: "trash" }
  | { type: "space"; name: string }
  | { type: "folder"; id: string; space: string; path: string };

export const KINDS: { value: PageKind | null; label: string }[] = [
  { value: null, label: "All" },
  { value: "html", label: "HTML" },
  { value: "md", label: "Markdown" },
  { value: "slides", label: "Slides" },
  { value: "app", label: "Apps" },
];

/** The API query for a view, kind filter and search text. */
export function queryFor(view: View, kind: PageKind | null, q: string): PageListQuery {
  const query: PageListQuery = {};
  if (view.type === "mine") query.owner = "me";
  if (view.type === "shared") query.shared = "true";
  if (view.type === "trash") query.trash = "true";
  if (view.type === "space") query.space = view.name;
  if (view.type === "folder") query.folder = view.id;
  if (kind) query.kind = kind;
  const text = q.trim();
  if (text) query.q = text.slice(0, 200);
  return query;
}

/** "5 min ago", "yesterday", or a date for anything older than a week. */
export function updatedLabel(ms: number, now: number = Date.now()): string {
  const diff = Math.max(0, now - ms);
  const min = Math.round(diff / 60_000);
  const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
  if (min < 1) return "just now";
  if (min < 60) return rtf.format(-min, "minute");
  const h = Math.round(min / 60);
  if (h < 24) return rtf.format(-h, "hour");
  const d = Math.round(h / 24);
  if (d < 7) return rtf.format(-d, "day");
  return new Date(ms).toLocaleDateString(undefined, { dateStyle: "medium" });
}

/** What the hint under the list says: how an agent does the same thing. */
export function agentHint(
  view: View,
  personal?: string,
  search?: string,
): { lead: string; cmd: string } {
  if (search) return { lead: "Agents search with", cmd: `awiki search "${search}"` };
  if (view.type === "shared") return { lead: "Agents list these with", cmd: "awiki list --shared" };
  if (view.type === "trash")
    return { lead: "Agents list and restore these with", cmd: "awiki list --trash" };
  return { lead: "Agents add pages with", cmd: publishHint(view, personal) };
}

/** The command an agent runs to add a page here. */
export function publishHint(view: View, personal?: string): string {
  if (view.type === "space") return `awiki publish report.html --space ${view.name}`;
  if (view.type === "folder") {
    const space = view.space === personal ? "" : ` --space ${view.space}`;
    return `awiki publish report.html --folder "${view.path}"${space}`;
  }
  return "awiki publish report.html";
}

export function sameView(a: View, b: View): boolean {
  if (a.type === "space" && b.type === "space") return a.name === b.name;
  if (a.type === "folder" && b.type === "folder") return a.id === b.id;
  return a.type === b.type && a.type !== "space" && a.type !== "folder";
}
