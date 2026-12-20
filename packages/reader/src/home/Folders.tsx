/**
 * Folders on the home page (D31): the tree under each space in the sidebar,
 * the header of an open folder (rename, delete) and the per-page "folders"
 * menu. Every change goes through the API, which checks `canCreateIn` again;
 * `can_edit` only decides which buttons show.
 */
import { useEffect, useRef, useState } from "preact/hooks";
import {
  ApiError,
  addToFolder,
  createFolder,
  deleteFolder,
  type Folder,
  listFolders,
  type PageSummary,
  removeFromFolder,
  updateFolder,
} from "../shell/api.js";
import "./folders.css";

export type FoldersBySpace = Record<string, Folder[]>;

const message = (err: unknown, fallback: string) =>
  err instanceof ApiError ? err.message : fallback;

/** Folders of every space the viewer belongs to, reloadable after a change. */
export function useFolders(spaces: string[]) {
  const [folders, setFolders] = useState<FoldersBySpace>({});
  const reload = async (only?: string) => {
    const names = only ? [only] : spaces;
    const loaded = await Promise.all(
      names.map(async (s) => [s, await listFolders(s).catch(() => [])] as const),
    );
    setFolders((prev) => ({ ...prev, ...Object.fromEntries(loaded) }));
  };
  // Load once per set of spaces.
  useEffect(() => {
    void reload();
  }, [spaces.join("\n")]);
  return { folders, reload };
}

const FOLDER_ICON = "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z";

function FolderIcon() {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d={FOLDER_ICON} />
    </svg>
  );
}

/** An inline "name + Enter" field; Escape or blur with nothing typed cancels. */
function NameField(props: {
  label: string;
  initial?: string;
  onSubmit: (name: string) => Promise<void>;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(props.initial ?? "");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), []);
  const submit = async (e: Event) => {
    e.preventDefault();
    const name = value.trim();
    if (!name || busy) return;
    setBusy(true);
    try {
      await props.onSubmit(name);
    } catch (error) {
      setErr(message(error, "Couldn't save the folder."));
      setBusy(false);
    }
  };
  return (
    <form class="folder-name" onSubmit={(e) => void submit(e)}>
      <input
        ref={input}
        aria-label={props.label}
        maxLength={24}
        value={value}
        disabled={busy}
        aria-invalid={err ? true : undefined}
        onInput={(e) => setValue((e.currentTarget as HTMLInputElement).value.replace("/", ""))}
        onKeyDown={(e) => {
          if (e.key === "Escape") props.onCancel();
        }}
        onBlur={() => {
          if (!value.trim()) props.onCancel();
        }}
      />
      {err && (
        <span class="folder-err" role="alert">
          {err}
        </span>
      )}
    </form>
  );
}

/** The folder tree of one space, under its entry in the sidebar. */
export function FolderNav(props: {
  space: string;
  folders: Folder[];
  canEdit: boolean;
  openId: string | null;
  onOpen: (f: Folder) => void;
  onChanged: () => Promise<void>;
}) {
  // "top" or a folder id: where the new-folder field is showing.
  const [adding, setAdding] = useState<string | null>(null);
  const add = async (name: string, parent: Folder | null) => {
    const f = await createFolder(props.space, name, parent?.id ?? null);
    setAdding(null);
    await props.onChanged();
    props.onOpen(f);
  };
  const children = (parent: string | null) => props.folders.filter((f) => f.parent_id === parent);
  const branch = (parent: Folder | null) => {
    const list = children(parent?.id ?? null);
    const key = parent?.id ?? "top";
    if (list.length === 0 && adding !== key) return null;
    return (
      <ul class="folders">
        {list.map((f) => (
          <li key={f.id}>
            <div class="folder-row">
              <button
                type="button"
                class={props.openId === f.id ? "folder-open on" : "folder-open"}
                aria-current={props.openId === f.id ? "page" : undefined}
                onClick={() => props.onOpen(f)}
              >
                <FolderIcon />
                <span>{f.name}</span>
              </button>
              {props.canEdit && f.depth < 3 && (
                <button
                  type="button"
                  class="folder-add"
                  aria-label={`New folder in ${f.path}`}
                  title="New folder inside"
                  onClick={() => setAdding(f.id)}
                >
                  +
                </button>
              )}
            </div>
            {branch(f)}
          </li>
        ))}
        {adding === key && (
          <li>
            <NameField
              label={parent ? `New folder in ${parent.path}` : `New folder in ${props.space}`}
              onSubmit={(name) => add(name, parent)}
              onCancel={() => setAdding(null)}
            />
          </li>
        )}
      </ul>
    );
  };
  return (
    <>
      {branch(null)}
      {props.canEdit && adding !== "top" && (
        <button
          type="button"
          class="folder-new"
          aria-label={`New folder in ${props.space}`}
          onClick={() => setAdding("top")}
        >
          + New folder
        </button>
      )}
    </>
  );
}

/** Rename and delete for the open folder. */
export function FolderActions(props: {
  folder: Folder;
  canEdit: boolean;
  onRenamed: (f: Folder) => Promise<void>;
  onDeleted: () => Promise<void>;
}) {
  const [mode, setMode] = useState<"idle" | "rename" | "delete">("idle");
  const [err, setErr] = useState<string | null>(null);
  // Reset when another folder opens.
  useEffect(() => {
    setMode("idle");
    setErr(null);
  }, [props.folder.id]);
  if (!props.canEdit) return null;
  const remove = async () => {
    try {
      await deleteFolder(props.folder.id);
      await props.onDeleted();
    } catch (error) {
      setErr(message(error, "Couldn't delete the folder."));
    }
  };
  return (
    <div class="folder-actions">
      {mode === "rename" ? (
        <NameField
          label="Folder name"
          initial={props.folder.name}
          onSubmit={async (name) => {
            const f = await updateFolder(props.folder.id, { name });
            setMode("idle");
            await props.onRenamed(f);
          }}
          onCancel={() => setMode("idle")}
        />
      ) : mode === "delete" ? (
        <fieldset class="confirm">
          <legend>Delete this folder and its subfolders? Pages stay.</legend>
          <button type="button" class="danger" onClick={() => void remove()}>
            Delete
          </button>
          <button type="button" onClick={() => setMode("idle")}>
            Cancel
          </button>
        </fieldset>
      ) : (
        <>
          <button type="button" onClick={() => setMode("rename")}>
            Rename
          </button>
          <button type="button" onClick={() => setMode("delete")}>
            Delete
          </button>
        </>
      )}
      {err && (
        <span class="folder-err" role="alert">
          {err}
        </span>
      )}
    </div>
  );
}

/** The ⋯ menu on a page row: put the page in a folder, or take it out of the open one. */
export function PageFolderMenu(props: {
  page: PageSummary;
  /** Folders the viewer can change, across spaces. */
  targets: Folder[];
  current: Folder | null;
  onChanged: (note: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [open]);
  if (props.targets.length === 0 && !props.current) return null;
  const run = async (fn: () => Promise<void>, note: string) => {
    try {
      await fn();
      setOpen(false);
      setErr(null);
      props.onChanged(note);
    } catch (error) {
      setErr(message(error, "Couldn't change the folder."));
    }
  };
  return (
    <div class="row-menu" ref={box}>
      <button
        type="button"
        class="row-menu-btn"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Folders for ${props.page.title}`}
        onClick={() => setOpen(!open)}
      >
        ⋯
      </button>
      {open && (
        <div class="row-menu-list" role="menu">
          {props.current && (
            <button
              type="button"
              role="menuitem"
              onClick={() =>
                void run(
                  () => removeFromFolder((props.current as Folder).id, props.page.id),
                  `Removed from ${(props.current as Folder).path}.`,
                )
              }
            >
              Remove from this folder
            </button>
          )}
          {props.targets.length > 0 && <p class="row-menu-h">Add to folder</p>}
          {props.targets
            .filter((f) => f.id !== props.current?.id)
            .map((f) => (
              <button
                type="button"
                role="menuitem"
                key={f.id}
                onClick={() =>
                  void run(() => addToFolder(f.id, props.page.id), `Added to ${f.path}.`)
                }
              >
                <span class="indent">{f.space.name} / </span>
                {f.path}
              </button>
            ))}
          {err && (
            <p class="folder-err" role="alert">
              {err}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
