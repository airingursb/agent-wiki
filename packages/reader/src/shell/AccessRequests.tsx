import { useEffect, useState } from "preact/hooks";
import { updatedLabel } from "../home/view.js";
import { ApiError } from "./api.js";
import { type AccessRequest, decideAccessRequest, listAccessRequests } from "./sharing-api.js";

/**
 * People asking for access to this page (§12.10), at the top of the share menu
 * while there are any. The same decisions as `awiki access decide`. A request's
 * message is the requester's own text and is rendered as text.
 */
export function AccessRequests({
  pageId,
  onError,
  onCount,
  onGranted,
}: {
  pageId: string;
  onError: (message: string | null) => void;
  /** How many still wait, for the badge. */
  onCount: (n: number) => void;
  /** Someone got access, so the people list changed. */
  onGranted: () => void;
}) {
  const [items, setItems] = useState<AccessRequest[]>([]);
  /** What the manager gives each requester, when not what they asked for. */
  const [scopes, setScopes] = useState<Record<string, AccessRequest["scope"]>>({});
  const [busy, setBusy] = useState(false);

  const show = (next: AccessRequest[]) => {
    setItems(next);
    onCount(next.length);
  };
  const load = async () => {
    try {
      show(await listAccessRequests(pageId));
    } catch (err) {
      onError(err instanceof ApiError ? err.message : "Couldn't load the access requests.");
    }
  };
  // Once each time the menu opens.
  useEffect(() => {
    void load();
  }, [pageId]);

  const decide = async (r: AccessRequest, decision: "reject" | AccessRequest["scope"]) => {
    if (busy) return;
    setBusy(true);
    onError(null);
    try {
      await decideAccessRequest(r.id, decision);
      show(items.filter((x) => x.id !== r.id));
      if (decision !== "reject") onGranted();
    } catch (err) {
      if (err instanceof ApiError && err.code === "conflict") {
        onError("Someone already decided this request.");
        await load();
        onGranted();
      } else onError(err instanceof ApiError ? err.message : "Something went wrong. Try again.");
    } finally {
      setBusy(false);
    }
  };

  if (items.length === 0) return null;
  return (
    <section class="awiki-share-requests" aria-label="Access requests" aria-busy={busy}>
      <span class="label">Asking for access</span>
      {items.map((r) => (
        <div class="request" key={r.id}>
          <div class="who">
            <span class="name">
              {r.requester.display_name} <span class="handle">@{r.requester.handle}</span>
            </span>
            <span class="desc">
              Wants to {r.scope} · {updatedLabel(r.created_at)}
            </span>
          </div>
          {r.message && <p class="message">{r.message}</p>}
          <div class="actions">
            <select
              aria-label={`Access to give @${r.requester.handle}`}
              value={scopes[r.id] ?? r.scope}
              onChange={(e) =>
                setScopes({
                  ...scopes,
                  [r.id]: (e.currentTarget as HTMLSelectElement).value as AccessRequest["scope"],
                })
              }
            >
              <option value="read">Can read</option>
              <option value="edit">Can edit</option>
            </select>
            <button
              type="button"
              class="primary"
              aria-label={`Approve @${r.requester.handle}`}
              onClick={() => void decide(r, scopes[r.id] ?? r.scope)}
            >
              Approve
            </button>
            <button
              type="button"
              aria-label={`Reject @${r.requester.handle}`}
              onClick={() => void decide(r, "reject")}
            >
              Reject
            </button>
          </div>
        </div>
      ))}
    </section>
  );
}
