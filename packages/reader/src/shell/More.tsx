import { useEffect, useRef, useState } from "preact/hooks";
import type { ShellInput } from "../input.js";
import type { ShellMessage } from "../protocol.js";
import { ApiError, type Asset, deleteAsset, listAssets, type Pdf, requestPdf } from "./api.js";
import { Icon } from "./Icon.js";
import "./more.css";

/**
 * The page's ⋯ menu: save as PDF (§14.5) and its files (§14.1). File names are
 * written by people and rendered as text. Files are added with the CLI.
 */

type View = "menu" | "pdf" | "files";

export type PdfState =
  | { step: "options" }
  | { step: "making" }
  | { step: "ready"; pdf: Pdf }
  | { step: "failed"; text: string }
  | { step: "unavailable" };

export function sizeLabel(bytes: number): string {
  if (bytes < 1024 ** 2) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
}

/** `used in v5`, `used in v1 to v4`, `used in v1, v3`, `not used`. */
export function usedIn(a: Asset): string {
  const v = [...(a.use?.versions ?? [])].sort((x, y) => x - y);
  const [first, last] = [v[0], v[v.length - 1]];
  if (first === undefined || last === undefined) return "not used";
  if (v.length > 2 && last - first === v.length - 1) return `used in v${first} to v${last}`;
  if (v.length > 4) return `used in ${v.length} versions, last in v${last}`;
  return `used in ${v.map((n) => `v${n}`).join(", ")}`;
}

const text = (err: unknown) =>
  err instanceof ApiError ? err.message : "Something went wrong. Try again.";

const POLL_MS = 1200;
const MAX_POLLS = 100;

export function More({ input, send }: { input: ShellInput; send: (m: ShellMessage) => void }) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<View>("menu");
  const [copied, setCopied] = useState(false);
  // Kept here, so closing the menu doesn't lose a PDF that is being made.
  const [pdf, setPdf] = useState<PdfState>({ step: "options" });
  const button = useRef<HTMLButtonElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const { page, version } = input;

  // Another version on screen needs another file.
  useEffect(() => setPdf({ step: "options" }), [version.id]);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!box.current?.contains(t) && !button.current?.contains(t)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpen(false);
      button.current?.focus();
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  useEffect(() => {
    if (open) box.current?.querySelector<HTMLElement>("button:not([data-close])")?.focus();
  }, [open, view]);

  const close = () => {
    setOpen(false);
    button.current?.focus();
  };
  const copy = async () => {
    const address = page.address ?? `${location.origin}/p/${page.id}`;
    try {
      await navigator.clipboard.writeText(address);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };

  return (
    <div class="awiki-more">
      <button
        type="button"
        ref={button}
        class="awiki-icon-btn"
        aria-label="More"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          setView("menu");
          setOpen(!open);
        }}
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <circle cx="5" cy="12" r="2" />
          <circle cx="12" cy="12" r="2" />
          <circle cx="19" cy="12" r="2" />
        </svg>
      </button>
      {open && (
        <div
          ref={box}
          class={`awiki-more-menu ${view}`}
          role="dialog"
          aria-label={
            view === "files" ? "Files on this page" : view === "pdf" ? "Save as PDF" : "More"
          }
        >
          {view === "menu" && (
            <>
              <button type="button" class="item" onClick={() => setView("pdf")}>
                <Icon name="download" />
                Save as PDF
              </button>
              <button type="button" class="item" onClick={() => setView("files")}>
                <Icon name="clip" />
                Files
              </button>
              <button type="button" class="item" onClick={() => void copy()}>
                <Icon name="link" />
                {copied ? "Copied" : "Copy address"}
              </button>
              <p class="info">
                {version.author.display_name}
                <br />v{version.number},{" "}
                {new Date(version.created_at).toLocaleString(undefined, {
                  dateStyle: "medium",
                  timeStyle: "short",
                })}
              </p>
            </>
          )}
          {view === "pdf" && <SavePdf input={input} state={pdf} set={setPdf} send={send} />}
          {view === "files" && <Files input={input} close={close} />}
        </div>
      )}
    </div>
  );
}

function SavePdf({
  input,
  state,
  set,
  send,
}: {
  input: ShellInput;
  state: PdfState;
  set: (s: PdfState) => void;
  send: (m: ShellMessage) => void;
}) {
  const [paper, setPaper] = useState<"a4" | "letter">("a4");
  const [landscape, setLandscape] = useState(false);
  const deck = input.version.kind === "slides";
  const make = async () => {
    set({ step: "making" });
    try {
      for (let i = 0; i < MAX_POLLS; i++) {
        const pdf = await requestPdf(input.page.id, {
          version: input.version.id,
          ...(deck ? {} : { paper, landscape }),
        });
        if (pdf.state === "ready") return set({ step: "ready", pdf });
        if (pdf.state === "failed") break;
        await new Promise((r) => setTimeout(r, POLL_MS));
      }
      set({ step: "failed", text: "This page took too long to draw, so no PDF was made." });
    } catch (err) {
      if (err instanceof ApiError && err.code === "unavailable") set({ step: "unavailable" });
      else set({ step: "failed", text: text(err) });
    }
  };
  const print = (
    <button type="button" class="big" onClick={() => send({ type: "print" })}>
      Print from this browser
    </button>
  );
  if (state.step === "making")
    return (
      <div class="pdf" aria-live="polite">
        <strong>Making the PDF</strong>
        <div class="progress" />
        <p class="small">You can close this. The file will be here when you come back.</p>
      </div>
    );
  if (state.step === "ready")
    return (
      <div class="pdf">
        <strong>PDF ready</strong>
        <p class="file">
          <Icon name="file" size={20} />
          <span>
            <b>{input.page.title}.pdf</b>
            {state.pdf.size !== null && <small>{sizeLabel(state.pdf.size)}</small>}
          </span>
        </p>
        <a class="big primary" href={state.pdf.url ?? "#"} download={`${input.page.title}.pdf`}>
          Download
        </a>
        <button type="button" class="big" onClick={() => set({ step: "options" })}>
          Other options
        </button>
      </div>
    );
  if (state.step === "unavailable")
    return (
      <div class="pdf">
        <strong>Save as PDF</strong>
        <p class="awiki-share-warn">This server can't make PDFs yet. An admin can turn it on.</p>
        {print}
      </div>
    );
  return (
    <div class="pdf">
      <strong>Save as PDF</strong>
      {state.step === "failed" && <p class="awiki-share-error">{state.text}</p>}
      {!deck && (
        <>
          <Choice
            label="Paper"
            options={[
              ["a4", "A4"],
              ["letter", "Letter"],
            ]}
            value={paper}
            set={(v) => setPaper(v as "a4" | "letter")}
          />
          <Choice
            label="Orientation"
            options={[
              ["portrait", "Portrait"],
              ["landscape", "Landscape"],
            ]}
            value={landscape ? "landscape" : "portrait"}
            set={(v) => setLandscape(v === "landscape")}
          />
        </>
      )}
      <button type="button" class="big primary" onClick={() => void make()}>
        {state.step === "failed" ? "Try again" : "Make PDF"}
      </button>
      <p class="small">
        Version {input.version.number}.{" "}
        {deck ? "One slide on each page, without the notes." : "Text can be selected and searched."}
      </p>
    </div>
  );
}

function Choice({
  label,
  options,
  value,
  set,
}: {
  label: string;
  options: [string, string][];
  value: string;
  set: (v: string) => void;
}) {
  return (
    <fieldset class="awiki-seg">
      <legend class="awiki-sr">{label}</legend>
      {options.map(([v, name]) => (
        <button type="button" key={v} aria-pressed={v === value} onClick={() => set(v)}>
          {name}
        </button>
      ))}
    </fieldset>
  );
}

function Files({ input, close }: { input: ShellInput; close: () => void }) {
  const [items, setItems] = useState<Asset[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { id } = input.page;
  useEffect(() => {
    listAssets(id).then(setItems, (err) => {
      setItems([]);
      setError(text(err));
    });
  }, [id]);
  const remove = async (a: Asset) => {
    setError(null);
    try {
      await deleteAsset(a.id);
      setItems((all) => all?.filter((x) => x.id !== a.id) ?? null);
    } catch (err) {
      setError(text(err));
    }
  };
  const total = (items ?? []).reduce((n, a) => n + a.size, 0);
  return (
    <>
      <div class="awiki-share-head">
        <strong>Files on this page</strong>
        <button type="button" class="awiki-icon-btn" aria-label="Close" data-close onClick={close}>
          <Icon name="close" />
        </button>
      </div>
      {error && <p class="awiki-share-error">{error}</p>}
      {items === null && <p class="small pad">Loading…</p>}
      {items && items.length > 0 && (
        <ul class="files">
          {items.map((a) => (
            <FileRow key={a.id} a={a} canEdit={input.viewer.can_edit} remove={remove} />
          ))}
        </ul>
      )}
      <div class="foot">
        {items && (
          <p class="small">
            {items.length === 0
              ? "This page has no files."
              : `${items.length} ${items.length === 1 ? "file" : "files"}, ${sizeLabel(total)}.`}
          </p>
        )}
        {input.viewer.can_edit && <code>awiki asset put chart.png --page {id}</code>}
      </div>
    </>
  );
}

const RASTER = /^image\/(png|jpeg|gif|webp|avif)$/;

function FileRow({
  a,
  canEdit,
  remove,
}: {
  a: Asset;
  canEdit: boolean;
  remove: (a: Asset) => Promise<void>;
}) {
  const [sure, setSure] = useState(false);
  const [busy, setBusy] = useState(false);
  const name = a.filename ?? a.id;
  const url = `/api/v1/assets/${a.id}/content`;
  const unused = (a.use?.versions.length ?? 0) === 0;
  return (
    <li>
      <span class="preview">
        {RASTER.test(a.mime) ? (
          <img src={url} alt="" loading="lazy" />
        ) : (
          <Icon name={a.mime.startsWith("image/") ? "picture" : "file"} size={18} />
        )}
      </span>
      <span class="name">
        <b title={name}>{name}</b>
        <small>
          {sizeLabel(a.size)} · {usedIn(a)}
        </small>
      </span>
      {sure ? (
        <>
          <button
            type="button"
            class="awiki-c-btn"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              await remove(a);
              setBusy(false);
              setSure(false);
            }}
          >
            Delete
          </button>
          <button type="button" class="awiki-c-btn" onClick={() => setSure(false)}>
            Keep
          </button>
        </>
      ) : (
        <>
          {canEdit && unused && (
            <button
              type="button"
              class="awiki-icon-btn"
              aria-label={`Delete ${name}`}
              onClick={() => setSure(true)}
            >
              <Icon name="trash" />
            </button>
          )}
          <a class="awiki-icon-btn" aria-label={`Download ${name}`} href={url} download={name}>
            <Icon name="download" />
          </a>
        </>
      )}
    </li>
  );
}
