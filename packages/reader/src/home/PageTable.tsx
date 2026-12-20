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

export function PageTable(props: {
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
}) {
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
                  <span class={`kind kind-${p.kind}`} aria-hidden="true">
                    {KIND_TAG[p.kind]}
                  </span>
                  <span class="name">
                    <a href={`/p/${p.id}`}>{p.title}</a>
                    <span class="where">{p.space.name}</span>
                  </span>
                </div>
              </td>
              <td>
                <span class={`vis vis-${p.visibility}`}>{VIS_LABEL[p.visibility]}</span>
              </td>
              <td>
                <time dateTime={new Date(p.updated_at).toISOString()}>
                  {props.updatedLabel(p.updated_at)}
                </time>
              </td>
              <td>{p.live ? `v${p.live.number}` : "—"}</td>
              <td>{p.owner.handle === props.me ? "You" : p.owner.display_name}</td>
              <td class="row-actions wide">
                <PageFolderMenu
                  page={p}
                  targets={props.targets}
                  current={props.current}
                  onChanged={props.onFolderChanged}
                />
                <TrashButton page={p} onDeleted={props.onDeleted} onError={props.onError} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
