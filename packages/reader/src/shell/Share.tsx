import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { ShareInput, Visibility } from "../input.js";
import { AccessRequests } from "./AccessRequests.js";
import { ApiError, deleteGrant, type Grant, listGrants, putGrant, updateSharing } from "./api.js";
import { ShareLinks } from "./ShareLinks.js";
import "./sharing.css";

/**
 * The visibility badge in the top bar and, for people who may change sharing,
 * the share menu it opens (design §8.2). Every change is saved at once through
 * the existing page and grant routes; the server re-checks permissions, so this
 * menu only decides what to offer. Names and handles are rendered as text.
 */
const LABEL: Record<Visibility, string> = {
  private: "Private",
  password: "Password",
  internal: "Internal",
  public: "Public",
};

const OPTIONS: { value: Visibility; title: string; desc: string }[] = [
  { value: "private", title: "Private", desc: "You, members of this space and the people below." },
  {
    value: "internal",
    title: "Everyone signed in",
    desc: "Any member of this wiki. Not visitors.",
  },
  { value: "public", title: "Anyone with the link", desc: "No sign-in needed." },
  { value: "password", title: "Anyone with the password", desc: "Readers enter it once." },
];

/** `link_edit` only means something when people beyond the grants can open the page. */
export const linkEditApplies = (v: Visibility) => v === "internal" || v === "public";

/** The command an agent would run for the same setting (CLI parity, AGENTS.md rule 1). */
export function shareCommand(pageId: string, v: Visibility, linkEdit: boolean): string {
  const pw = v === "password" ? " --password <password>" : ` --visibility ${v}`;
  return `awiki share ${pageId}${pw}${linkEditApplies(v) && linkEdit ? " --link edit" : ""}`;
}

function message(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.code === "forbidden") return "You can't change sharing on this page.";
    return err.message;
  }
  return "Something went wrong. Try again.";
}

const UNDO_MS = 5000;

export function Share({
  pageId,
  visibility: initial,
  share,
}: {
  pageId: string;
  visibility: Visibility;
  share: ShareInput | null;
}) {
  const [vis, setVis] = useState(initial);
  const [linkEdit, setLinkEdit] = useState(share?.link_edit ?? false);
  // Notifications about access requests link to #share (§15.4).
  const [open, setOpen] = useState(() => share !== null && location.hash === "#share");
  /** Access requests still waiting, for the badge. */
  const [waiting, setWaiting] = useState(share?.requests ?? 0);
  const [busy, setBusy] = useState(false);
  /** A visibility being saved: shown as chosen until the server answers. */
  const [pending, setPending] = useState<Visibility | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [askPassword, setAskPassword] = useState(false);
  const [password, setPassword] = useState("");
  const [copied, setCopied] = useState(false);
  const [grants, setGrants] = useState<Grant[] | null>(null);
  const [handle, setHandle] = useState("");
  const [removed, setRemoved] = useState<Grant | null>(null);
  const badge = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const undoTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const close = (focusBadge = true) => {
    // So that following the same notification again opens the menu again.
    if (location.hash === "#share") history.replaceState(null, "", location.pathname);
    setOpen(false);
    setAskPassword(false);
    setError(null);
    if (focusBadge) badge.current?.focus();
  };

  useEffect(() => () => clearTimeout(undoTimer.current), []);

  // The same link followed while the page is already open.
  useEffect(() => {
    if (!share) return;
    const on = () => location.hash === "#share" && setOpen(true);
    addEventListener("hashchange", on);
    return () => removeEventListener("hashchange", on);
  }, [share]);

  // Load the grants the first time the menu opens.
  useEffect(() => {
    if (!open || grants !== null) return;
    listGrants(pageId).then(setGrants, (err) => {
      setGrants([]);
      setError(message(err));
    });
  }, [open, grants, pageId]);

  // Focus the current choice on open; close on a press outside.
  useLayoutEffect(() => {
    if (!open) return;
    dialog.current?.querySelector<HTMLInputElement>("input[type=radio]:checked")?.focus();
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!dialog.current?.contains(t) && !badge.current?.contains(t)) close(false);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [open]);

  if (!share) {
    return <span class={`awiki-visibility vis-${vis}`}>{LABEL[vis]}</span>;
  }

  const save = async (change: Parameters<typeof updateSharing>[1]) => {
    setBusy(true);
    setError(null);
    try {
      const next = await updateSharing(pageId, change);
      setVis(next.visibility);
      setLinkEdit(next.link_edit);
      return true;
    } catch (err) {
      setError(message(err));
      return false;
    } finally {
      setBusy(false);
    }
  };

  // Controls stay enabled while saving (disabling them would drop keyboard focus);
  // a second change waits for the first.
  const pick = (v: Visibility) => {
    if (busy) return;
    if (v === "password") {
      setAskPassword(true);
      setError(null);
      return;
    }
    setAskPassword(false);
    if (v === vis) return;
    setPending(v);
    void save({ visibility: v }).finally(() => setPending(null));
  };

  const setPw = async (e: Event) => {
    e.preventDefault();
    if (password.length < 8) {
      setError("Password must be at least 8 characters.");
      return;
    }
    if (await save({ visibility: "password", password })) {
      setPassword("");
      setAskPassword(false);
    }
  };

  const grantAction = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
      return true;
    } catch (err) {
      setError(message(err));
      return false;
    }
  };

  const add = async (e: Event) => {
    e.preventDefault();
    const h = handle.trim().replace(/^@/, "");
    if (!h) return;
    await grantAction(async () => {
      try {
        const g = await putGrant(pageId, h, "read");
        setGrants((gs) => [...(gs ?? []).filter((x) => x.user.handle !== g.user.handle), g]);
        setHandle("");
      } catch (err) {
        if (err instanceof ApiError && err.code === "not_found")
          throw new ApiError("not_found", `No user @${h}.`, null);
        throw err;
      }
    });
  };

  const changeScope = (g: Grant, scope: Grant["scope"]) =>
    grantAction(async () => {
      const next = await putGrant(pageId, g.user.handle, scope);
      setGrants((gs) => (gs ?? []).map((x) => (x.user.handle === g.user.handle ? next : x)));
    });

  const remove = (g: Grant) =>
    grantAction(async () => {
      await deleteGrant(pageId, g.user.handle);
      setGrants((gs) => (gs ?? []).filter((x) => x.user.handle !== g.user.handle));
      setRemoved(g);
      clearTimeout(undoTimer.current);
      undoTimer.current = setTimeout(() => setRemoved(null), UNDO_MS);
    });

  const undo = (g: Grant) =>
    grantAction(async () => {
      const back = await putGrant(pageId, g.user.handle, g.scope);
      setGrants((gs) => [...(gs ?? []), back]);
      setRemoved(null);
    });

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(`${location.origin}/p/${pageId}`);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setError("Couldn't copy. Select the link and copy it.");
    }
  };

  // Keep Tab inside the menu, Escape closes it.
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      close();
      return;
    }
    if (e.key !== "Tab" || !dialog.current) return;
    const items = [
      ...dialog.current.querySelectorAll<HTMLElement>(
        "button:not([disabled]), input:not([disabled]):not([type=radio]), input[type=radio]:checked, select",
      ),
    ];
    const first = items[0];
    const last = items[items.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last?.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first?.focus();
    }
  };

  const editable = linkEditApplies(vis);
  const shown = askPassword ? "password" : (pending ?? vis);

  return (
    <div class="awiki-share">
      <button
        ref={badge}
        type="button"
        class={`awiki-visibility vis-${vis} awiki-share-badge`}
        aria-haspopup="dialog"
        aria-expanded={open}
        title="Share"
        onClick={() => (open ? close() : setOpen(true))}
      >
        {LABEL[vis]}
        {waiting > 0 && (
          <span class="awiki-share-waiting">
            {waiting} {waiting === 1 ? "request" : "requests"}
          </span>
        )}
        <svg
          width="12"
          height="12"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          aria-hidden="true"
        >
          <path d="M6 9l6 6 6-6" />
        </svg>
      </button>
      {open && (
        <div
          ref={dialog}
          class="awiki-share-menu"
          role="dialog"
          aria-label="Share"
          onKeyDown={onKeyDown}
        >
          <div class="awiki-share-head">
            <strong>Share</strong>
            <button type="button" class="awiki-icon-btn" aria-label="Close" onClick={() => close()}>
              <svg
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                aria-hidden="true"
              >
                <path d="M6 6l12 12M18 6L6 18" />
              </svg>
            </button>
          </div>
          {error && (
            <p class="awiki-share-error" role="alert">
              {error}
            </p>
          )}
          <AccessRequests
            pageId={pageId}
            onError={setError}
            onCount={setWaiting}
            onGranted={() => setGrants(null)}
          />
          <div class="awiki-share-link">
            <input
              aria-label="Page link"
              readOnly
              value={`${location.origin}/p/${pageId}`}
              onFocus={(e) => (e.currentTarget as HTMLInputElement).select()}
            />
            <button type="button" onClick={copy}>
              {copied ? "Copied" : "Copy link"}
            </button>
          </div>
          <fieldset class="awiki-share-who" aria-busy={busy}>
            <legend>Who can open it</legend>
            {OPTIONS.map((o) => (
              <label key={o.value} class={o.value === shown ? "checked" : undefined}>
                <input
                  type="radio"
                  name="awiki-vis"
                  value={o.value}
                  checked={o.value === shown}
                  aria-label={o.title}
                  aria-describedby={`awiki-vis-${o.value}-desc`}
                  onChange={() => pick(o.value)}
                />
                <span>
                  <span class="title" aria-hidden="true">
                    {o.title}
                  </span>
                  <span class="desc" id={`awiki-vis-${o.value}-desc`}>
                    {o.desc}
                  </span>
                </span>
              </label>
            ))}
            {askPassword && (
              <form class="awiki-share-password" onSubmit={setPw}>
                <input
                  type="password"
                  aria-label="Page password"
                  placeholder="At least 8 characters"
                  autocomplete="new-password"
                  value={password}
                  onInput={(e) => setPassword((e.currentTarget as HTMLInputElement).value)}
                />
                <button type="submit" class="primary">
                  {vis === "password" ? "Change" : "Set"}
                </button>
              </form>
            )}
            {vis === "public" && !askPassword && (
              <p class="awiki-share-warn">
                Anyone with the link can read it without signing in, and link previews show its
                title.
              </p>
            )}
          </fieldset>
          <label class={`awiki-share-edit${editable ? "" : " off"}`}>
            <span>
              <span class="title">People who can open it can also edit</span>
              <span class="desc">
                {editable
                  ? "Signed-in people only. Anonymous readers never edit."
                  : "Only for “Everyone signed in” or “Anyone with the link”."}
              </span>
            </span>
            <input
              type="checkbox"
              checked={editable && linkEdit}
              disabled={!editable}
              onChange={() => !busy && void save({ link_edit: !linkEdit })}
            />
          </label>
          <div class="awiki-share-people">
            <span class="label">People with access</span>
            <div class="row">
              <span class="name">
                {share.owner.display_name} <span class="handle">@{share.owner.handle}</span>
              </span>
              <span class="role">Owner</span>
            </div>
            {grants === null && <span class="desc">Loading…</span>}
            {grants?.map((g) => (
              <div class="row" key={g.user.handle}>
                <span class="name">
                  {g.user.display_name} <span class="handle">@{g.user.handle}</span>
                </span>
                <select
                  aria-label={`Access for @${g.user.handle}`}
                  value={g.scope}
                  onChange={(e) =>
                    void changeScope(
                      g,
                      (e.currentTarget as HTMLSelectElement).value as Grant["scope"],
                    )
                  }
                >
                  <option value="read">Can read</option>
                  <option value="edit">Can edit</option>
                </select>
                <button
                  type="button"
                  class="awiki-icon-btn"
                  aria-label={`Remove @${g.user.handle}`}
                  onClick={() => void remove(g)}
                >
                  <svg
                    width="14"
                    height="14"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="2"
                    aria-hidden="true"
                  >
                    <path d="M6 6l12 12M18 6L6 18" />
                  </svg>
                </button>
              </div>
            ))}
            {removed && (
              <div class="row undo" role="status">
                <span class="desc">Removed @{removed.user.handle}</span>
                <button type="button" class="link" onClick={() => void undo(removed)}>
                  Undo
                </button>
              </div>
            )}
            <form class="awiki-share-add" onSubmit={add}>
              <input
                aria-label="Add a person by handle"
                placeholder="@handle"
                autocomplete="off"
                value={handle}
                onInput={(e) => setHandle((e.currentTarget as HTMLInputElement).value)}
              />
              <button type="submit">Add</button>
            </form>
          </div>
          <ShareLinks pageId={pageId} onError={setError} />
          <div class="awiki-share-cli">
            <code>{shareCommand(pageId, vis, linkEdit)}</code>
          </div>
        </div>
      )}
    </div>
  );
}
