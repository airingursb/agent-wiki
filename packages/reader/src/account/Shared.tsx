import { useEffect, useState } from "preact/hooks";
import { ApiError, api } from "./api.js";
import { Brand } from "./Brand.js";

/**
 * Opening a share link (`/share#<secret>`, D38), the browser's side of
 * `awiki share-link redeem`. The secret is the URL fragment, which never
 * reaches the server's logs; it goes in a POST body. A signed-out visitor
 * signs in first, and since /login can't carry a fragment, the secret waits in
 * this tab's session storage until they are back. Redeeming takes a click, so
 * nobody spends a one-time link on the wrong account.
 */
const SECRET = /^[A-Za-z0-9_-]{43}$/;
export const PENDING_SHARE_KEY = "awiki-share-link";
const SIGN_IN = "/login?next=/share";
const DEAD = "This share link doesn't work. It may have been used up, expired or revoked.";

export function secretFromHash(hash: string): string | null {
  const secret = hash.replace(/^#/, "");
  return SECRET.test(secret) ? secret : null;
}

/** Storage can be turned off; then the link has to be opened again after signing in. */
function keep(secret: string | null): boolean {
  try {
    if (secret) sessionStorage.setItem(PENDING_SHARE_KEY, secret);
    else sessionStorage.removeItem(PENDING_SHARE_KEY);
    return true;
  } catch {
    return false;
  }
}

/** The secret in the address, or the one kept while signing in; out of the address bar once read. */
function takeSecret(): string | null {
  const hash = location.hash;
  if (hash) {
    history.replaceState(null, "", location.pathname);
    return secretFromHash(hash);
  }
  try {
    return secretFromHash(sessionStorage.getItem(PENDING_SHARE_KEY) ?? "");
  } catch {
    return null;
  }
}

export function Shared({
  me,
  go = (url: string) => location.assign(url),
}: {
  me: { handle: string; display_name: string } | null;
  /** Leaves this page; replaced in tests. */
  go?: (url: string) => void;
}) {
  const [secret] = useState(takeSecret);
  const [kept] = useState(() => keep(me ? null : secret));
  const [dead, setDead] = useState(secret ? null : "This share link is incomplete.");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Another link pasted into this tab only changes the fragment: start over with it.
  useEffect(() => {
    const on = () => location.hash && location.reload();
    addEventListener("hashchange", on);
    return () => removeEventListener("hashchange", on);
  }, []);

  const open = async () => {
    if (!secret || busy) return;
    setBusy(true);
    setError(null);
    try {
      const { page } = await api.redeemShareLink(secret);
      go(`/p/${encodeURIComponent(page.id)}`);
    } catch (err) {
      setBusy(false);
      if (err instanceof ApiError && err.code === "not_found") setDead(DEAD);
      else if (err instanceof ApiError && err.code === "unauthenticated") {
        // Signed out in another tab, or the session ended: sign in and come back.
        keep(secret);
        go(SIGN_IN);
      } else setError(err instanceof ApiError ? err.message : "Something went wrong. Try again.");
    }
  };

  return (
    <div class="awiki-join">
      <Brand />
      <main class="card join-card">
        <h1>A page was shared with you</h1>
        {dead ? (
          <>
            <p class="notice notice-err" role="alert">
              {dead}
            </p>
            <p class="muted">Ask whoever sent it for a new link.</p>
          </>
        ) : me ? (
          <>
            <p>
              You're signed in as <strong>{me.display_name}</strong> (@{me.handle}). Opening the
              page gives this account access to it.
            </p>
            {error && (
              <p class="notice notice-err" role="alert">
                {error}
              </p>
            )}
            <button
              type="button"
              class="btn btn-primary btn-wide"
              aria-busy={busy}
              onClick={() => void open()}
            >
              {busy ? "Opening…" : "Open the page"}
            </button>
            <p class="muted">
              Not you?{" "}
              <a href={SIGN_IN} onClick={() => void keep(secret)}>
                Use another account
              </a>
            </p>
          </>
        ) : (
          <>
            <p>Sign in to open it. The link gives access to the account you sign in with.</p>
            {!kept && (
              <p class="notice notice-info">
                This browser doesn't let the page keep the link. After signing in, open the link
                again.
              </p>
            )}
            <a class="btn btn-primary btn-wide" href={SIGN_IN}>
              Sign in
            </a>
            <p class="muted">No account? Ask whoever sent the link to have you invited.</p>
          </>
        )}
      </main>
    </div>
  );
}
