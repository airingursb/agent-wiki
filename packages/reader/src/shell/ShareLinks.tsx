import { useEffect, useState } from "preact/hooks";
import { ApiError } from "./api.js";
import { createShareLink, listShareLinks, revokeShareLink, type ShareLink } from "./sharing-api.js";

/**
 * Share links (§12.5, D38) in the share menu: links that give this one page to
 * whoever opens them while signed in, visitors included. The same as
 * `awiki share-link`. A new link is shown once; the server keeps only a hash.
 */
const USES = [1, 5, 25, 100];
const DAYS = [1, 7, 30];
const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** The command an agent would run for the same link (CLI parity, AGENTS.md rule 1). */
export function shareLinkCommand(
  pageId: string,
  o: { scope: string; uses: number; days: number },
): string {
  return `awiki share-link ${pageId} --scope ${o.scope} --max-uses ${o.uses} --expires-in ${o.days}d`;
}

const until = (ms: number) =>
  new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric" });

export function ShareLinks({
  pageId,
  onError,
}: {
  pageId: string;
  onError: (message: string | null) => void;
}) {
  const [links, setLinks] = useState<ShareLink[] | null>(null);
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState({ scope: "read" as ShareLink["scope"], uses: 1, days: 7 });
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  /** The link just made, shown until the menu closes or another is made. */
  const [made, setMade] = useState<{ id: string; url: string } | null>(null);
  const [copied, setCopied] = useState(false);

  // Once each time the menu opens.
  useEffect(() => {
    listShareLinks(pageId).then(setLinks, (err: unknown) => {
      setLinks([]);
      onError(err instanceof ApiError ? err.message : "Couldn't load the share links.");
    });
  }, [pageId]);

  const act = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    onError(null);
    try {
      await fn();
    } catch (err) {
      onError(err instanceof ApiError ? err.message : "Something went wrong. Try again.");
    } finally {
      setBusy(false);
    }
  };

  const create = (e: Event) => {
    e.preventDefault();
    void act(async () => {
      const res = await createShareLink(pageId, {
        scope: form.scope,
        max_uses: form.uses,
        expires_in_days: form.days,
        ...(note.trim() ? { note: note.trim() } : {}),
      });
      setLinks((ls) => [res.share_link, ...(ls ?? [])]);
      setMade({ id: res.share_link.id, url: res.url });
      setCopied(false);
      setAdding(false);
      setNote("");
    });
  };

  const revoke = (l: ShareLink) =>
    act(async () => {
      await revokeShareLink(l.id);
      setLinks((ls) => (ls ?? []).filter((x) => x.id !== l.id));
      if (made?.id === l.id) setMade(null);
    });

  const copy = async () => {
    if (!made) return;
    try {
      await navigator.clipboard.writeText(made.url);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      onError("Couldn't copy. Select the link and copy it.");
    }
  };

  return (
    <section class="awiki-share-links" aria-label="Share links" aria-busy={busy}>
      <div class="head">
        <span class="label">Share links</span>
        {!adding && (
          <button type="button" class="link" onClick={() => setAdding(true)}>
            New link
          </button>
        )}
      </div>
      <span class="desc">Give this page to whoever opens the link and signs in.</span>
      {made && (
        <div class="made" role="status">
          <div class="copy">
            <input
              aria-label="New share link"
              readOnly
              value={made.url}
              onFocus={(e) => (e.currentTarget as HTMLInputElement).select()}
            />
            <button type="button" onClick={() => void copy()}>
              {copied ? "Copied" : "Copy"}
            </button>
          </div>
          <span class="desc">Copy it now. It isn't shown again.</span>
        </div>
      )}
      {adding && (
        <form onSubmit={create}>
          <div class="options">
            <select
              aria-label="Access the link gives"
              value={form.scope}
              onChange={(e) =>
                setForm({
                  ...form,
                  scope: (e.currentTarget as HTMLSelectElement).value as ShareLink["scope"],
                })
              }
            >
              <option value="read">Can read</option>
              <option value="edit">Can edit</option>
            </select>
            <select
              aria-label="How many people can use it"
              value={form.uses}
              onChange={(e) =>
                setForm({ ...form, uses: Number((e.currentTarget as HTMLSelectElement).value) })
              }
            >
              {USES.map((n) => (
                <option key={n} value={n}>
                  {n === 1 ? "1 person" : `${n} people`}
                </option>
              ))}
            </select>
            <select
              aria-label="How long it works"
              value={form.days}
              onChange={(e) =>
                setForm({ ...form, days: Number((e.currentTarget as HTMLSelectElement).value) })
              }
            >
              {DAYS.map((n) => (
                <option key={n} value={n}>
                  {count(n, "day")}
                </option>
              ))}
            </select>
          </div>
          <input
            aria-label="Note, only managers see it"
            placeholder="Who it is for (only managers see this)"
            maxLength={200}
            value={note}
            onInput={(e) => setNote((e.currentTarget as HTMLInputElement).value)}
          />
          <div class="actions">
            <button type="submit" class="primary">
              Create link
            </button>
            <button type="button" onClick={() => setAdding(false)}>
              Cancel
            </button>
          </div>
          <code>{shareLinkCommand(pageId, form)}</code>
        </form>
      )}
      {links?.map((l) => (
        <div class="row" key={l.id}>
          <span class="name">
            {l.note ?? `Link by @${l.created_by.handle}`}
            <span class="desc">
              {l.scope === "edit" ? "Can edit" : "Can read"} · {l.uses} of {l.max_uses} used · until{" "}
              {until(l.expires_at)}
            </span>
          </span>
          <button
            type="button"
            class="link"
            aria-label={`Revoke ${l.note ?? `the link by @${l.created_by.handle}`}`}
            onClick={() => void revoke(l)}
          >
            Revoke
          </button>
        </div>
      ))}
    </section>
  );
}
