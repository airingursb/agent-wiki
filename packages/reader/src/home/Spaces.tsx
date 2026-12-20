import { useEffect, useRef, useState } from "preact/hooks";
import { ApiError, call } from "../shell/api.js";
import { safeAvatarUrl } from "./Avatar.js";
import { ICONS, Icon } from "./icons.js";
import "./spaces.css";

/**
 * Spaces in the home sidebar (D35): a space's picture or icon, the gear that
 * opens its settings, and the dialog that creates a team space. Titles and
 * names are user-written and rendered as text.
 */

/** A space's picture (a team picture, or a personal space's owner's), else its icon. */
export function SpaceIcon(props: {
  kind: "personal" | "team";
  url?: string | null | undefined;
  size?: number;
}) {
  const url = safeAvatarUrl(props.url);
  const size = props.size ?? 16;
  if (url) {
    return (
      <img
        class={`awiki-space-pic${props.kind === "personal" ? " round" : ""}`}
        src={url}
        alt=""
        width={size}
        height={size}
      />
    );
  }
  return <Icon d={props.kind === "personal" ? ICONS.space : ICONS.team} size={size} />;
}

export function SpaceGear(props: { name: string; label: string }) {
  return (
    <a
      class="space-gear"
      href={`/spaces/${encodeURIComponent(props.name)}/settings`}
      aria-label={`Settings for ${props.label}`}
      title="Space settings"
    >
      <Icon d={ICONS.gear} size={14} />
    </a>
  );
}

/** `[a-z0-9]` with inner hyphens, like the API's `SpaceName`. */
export const SPACE_NAME = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

/** A name suggested from a title: "Design Team" → "design-team". */
export function suggestName(title: string): string {
  return title
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/, "");
}

interface Created {
  name: string;
}

/** "+" next to Spaces, and the dialog it opens. Visitors don't get it. */
export function NewSpace(props: { onCreated: (name: string) => void }) {
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [name, setName] = useState("");
  const [touched, setTouched] = useState(false);
  const [vis, setVis] = useState("private");
  const [err, setErr] = useState<{ field: "name" | "form"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const first = useRef<HTMLInputElement>(null);
  const opener = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    first.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);

  const close = () => {
    setOpen(false);
    setErr(null);
    opener.current?.focus();
  };

  const submit = async (e: Event) => {
    e.preventDefault();
    const n = name.trim();
    if (!SPACE_NAME.test(n)) {
      setErr({ field: "name", text: "Use lowercase letters, digits and dashes." });
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      const made = await call<Created>("POST", "/spaces", {
        name: n,
        title: title.trim() || n,
        default_visibility: vis,
      });
      setOpen(false);
      props.onCreated(made.name);
    } catch (error) {
      if (error instanceof ApiError && error.code === "conflict")
        setErr({ field: "name", text: `“${n}” is already a person or a space. Try another name.` });
      else
        setErr({
          field: "form",
          text: error instanceof ApiError ? error.message : "Couldn't create the space.",
        });
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <button
        ref={opener}
        type="button"
        class="space-new"
        aria-label="New team space"
        title="New team space"
        onClick={() => {
          setTitle("");
          setName("");
          setTouched(false);
          setVis("private");
          setOpen(true);
        }}
      >
        <Icon d={ICONS.plus} size={14} />
      </button>
      {open && (
        <div class="awiki-modal-back">
          <div class="awiki-modal" role="dialog" aria-modal="true" aria-labelledby="new-space-h">
            <form class="form" onSubmit={(e) => void submit(e)}>
              <h2 id="new-space-h">New team space</h2>
              <label>
                Title
                <input
                  ref={first}
                  value={title}
                  maxLength={200}
                  placeholder="Engineering"
                  onInput={(e) => {
                    const t = (e.currentTarget as HTMLInputElement).value;
                    setTitle(t);
                    if (!touched) setName(suggestName(t));
                  }}
                />
              </label>
              <label>
                Name
                <input
                  value={name}
                  maxLength={64}
                  autocapitalize="none"
                  spellcheck={false}
                  required
                  aria-invalid={err?.field === "name" ? "true" : undefined}
                  aria-describedby="new-space-name-note"
                  onInput={(e) => {
                    setTouched(true);
                    setName((e.currentTarget as HTMLInputElement).value);
                  }}
                />
                {err?.field === "name" && (
                  <span class="field-err" role="alert">
                    {err.text}
                  </span>
                )}
                <span class="muted" id="new-space-name-note">
                  Lowercase letters, digits and dashes. Pages get addresses like awiki://
                  {name || "name"}/…, so it can't change later.
                </span>
              </label>
              <label>
                New pages start as
                <select
                  value={vis}
                  onChange={(e) => setVis((e.currentTarget as HTMLSelectElement).value)}
                >
                  <option value="private">Space members only (private)</option>
                  <option value="internal">Everyone signed in (internal)</option>
                  <option value="public">Anyone with the link (public)</option>
                </select>
              </label>
              <p class="muted">
                You become its admin. Add people from its settings once it exists.
              </p>
              {err?.field === "form" && (
                <p class="field-err" role="alert">
                  {err.text}
                </p>
              )}
              <div class="modal-actions">
                <button type="button" class="btn btn-quiet" onClick={close}>
                  Cancel
                </button>
                <button type="submit" class="btn btn-primary" disabled={busy}>
                  {busy ? "Creating…" : "Create space"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </>
  );
}
