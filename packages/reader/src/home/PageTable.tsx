import { useState } from "preact/hooks";
import type { Folder, PageKind, PageSummary } from "../shell/api.js";
import { PageFolderMenu } from "./Folders.js";
import { TrashButton } from "./Trash.js";

/** The live pages table on home: one row per page the viewer can read. Titles are text. */

export const KIND_TAG: Record<PageKind, string> = {
  html: "HTML",
  md: "MD",
  slides: "PPT",
  app: "APP",
};

const VIS_LABEL: Record<PageSummary["visibility"], string> = {
  private: "Private",
  password: "Password",
  internal: "Internal",
  public: "Public",
};

export type Layout = "list" | "grid";
const LAYOUT_KEY = "awiki-home-layout";

/** Remembered in this browser only. */
export function savedLayout(): Layout {
  try {
    return localStorage.getItem(LAYOUT_KEY) === "grid" ? "grid" : "list";
  } catch {
    return "list";
  }
}

export function saveLayout(l: Layout): void {
  try {
    localStorage.setItem(LAYOUT_KEY, l);
  } catch {
    // Private windows: it lasts until the page closes.
  }
}

/** The page's picture (§14.6), or the kind of page while there is none. */
export function Cover({ page }: { page: PageSummary }) {
  const [lost, setLost] = useState<string | null>(null);
  const tag = (
    <span class={`kind kind-${page.kind}`} aria-hidden="true">
      {KIND_TAG[page.kind]}
    </span>
  );
  if (!page.cover || lost === page.cover) return <span class="cover none">{tag}</span>;
  return (
    <span class="cover">
      <img
        src={page.cover}
        alt=""
        loading="lazy"
        decoding="async"
        onError={() => setLost(page.cover ?? null)}
      />
      {tag}
    </span>
  );
}

interface Props {
  items: PageSummary[];
  me: string;
  /** Folders the viewer can change, across spaces (for the row menu). */
  targets: Folder[];
  /** The open folder, when the viewer can change it. */
  current: Folder | null;
  updatedLabel: (ms: number) => string;
  onFolderChanged: (note: string) => void;
  onDeleted: (page: PageSummary) => void;
  onError: (text: string) => void;
}

const ownerOf = (p: PageSummary, me: string) =>
  p.owner.handle === me ? "You" : p.owner.display_name;

function Actions({ p, props }: { p: PageSummary; props: Props }) {
  return (
    <>
      <PageFolderMenu
        page={p}
        targets={props.targets}
        current={props.current}
        onChanged={props.onFolderChanged}
      />
      <TrashButton page={p} onDeleted={props.onDeleted} onError={props.onError} />
    </>
  );
}

const Updated = ({ p, props }: { p: PageSummary; props: Props }) => (
  <time dateTime={new Date(p.updated_at).toISOString()}>{props.updatedLabel(p.updated_at)}</time>
);

/** The same pages as cards with a large picture. */
export function PageGrid(props: Props) {
  return (
    <ul class="page-grid">
      {props.items.map((p) => (
        <li key={p.id}>
          <Cover page={p} />
          <div class="about">
            <a class="title" href={`/p/${p.id}`}>
              {p.title}
            </a>
            <span class="where">
              {p.space.name} · {ownerOf(p, props.me)} · <Updated p={p} props={props} />
            </span>
            <span class="row">
              <span class={`vis vis-${p.visibility}`}>{VIS_LABEL[p.visibility]}</span>
              <span class="row-actions">
                <Actions p={p} props={props} />
              </span>
            </span>
          </div>
        </li>
      ))}
    </ul>
  );
}

export function PageTable(props: Props) {
  return (
    <div class="table-box">
      <table class="pages">
        <thead>
          <tr>
            <th scope="col">Title</th>
            <th scope="col">Who can open</th>
            <th scope="col">Updated</th>
            <th scope="col">Version</th>
            <th scope="col">Owner</th>
            <th scope="col">
              <span class="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {props.items.map((p) => (
            <tr key={p.id}>
              <td>
                <div class="title">
                  <Cover page={p} />
                  <span class="name">
                    <a href={`/p/${p.id}`}>{p.title}</a>
                    <span class="where">{p.space.name}</span>
                    <span class="brief">
                      {ownerOf(p, props.me)} · {VIS_LABEL[p.visibility]} ·{" "}
                      {props.updatedLabel(p.updated_at)}
                    </span>
                  </span>
                </div>
              </td>
              <td>
                <span class={`vis vis-${p.visibility}`}>{VIS_LABEL[p.visibility]}</span>
              </td>
              <td>
                <Updated p={p} props={props} />
              </td>
              <td>{p.live ? `v${p.live.number}` : "—"}</td>
              <td>{ownerOf(p, props.me)}</td>
              <td class="row-actions wide">
                <Actions p={p} props={props} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
