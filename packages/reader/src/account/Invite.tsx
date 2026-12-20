import { useEffect, useState } from "preact/hooks";
import { ApiError, api } from "./api.js";

/**
 * Accepting an invite (design: "登录与接受邀请", D30). The code is the URL
 * fragment, which never reaches the server's logs; it goes in POST bodies.
 */
const CODE = /^[A-Za-z0-9_-]{43}$/;
const HANDLE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

export function codeFromHash(hash: string): string | null {
  const code = hash.replace(/^#/, "");
  return CODE.test(code) ? code : null;
}

/** A handle suggestion from a display name: "Jordan Lee" → "jordan-lee". */
export function suggestHandle(name: string): string {
  return name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/, "");
}

type Preview = Awaited<ReturnType<typeof api.checkInvite>>;

const ROLE_TEXT: Record<Preview["role"], string> = {
  member: "a member",
  visitor: "a visitor",
  admin: "an admin",
};

export function Invite({ signedIn }: { signedIn: boolean }) {
  const [code] = useState(() => codeFromHash(location.hash));
  const [preview, setPreview] = useState<Preview | null>(null);
  const [dead, setDead] = useState<string | null>(code ? null : "This invite link is incomplete.");
  const [form, setForm] = useState({ name: "", handle: "", password: "" });
  const [handleTouched, setHandleTouched] = useState(false);
  const [err, setErr] = useState<{ field?: string; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!code) return;
    // Drop the code from the address bar and history once we have it.
    history.replaceState(null, "", location.pathname);
    api
      .checkInvite(code)
      .then(setPreview, (e: unknown) =>
        setDead(
          e instanceof ApiError && e.code === "not_found"
            ? "This invite link doesn't work any more. It may have been used, expired or revoked."
            : e instanceof ApiError
              ? e.message
              : "Couldn't check the invite. Reload to try again.",
        ),
      );
  }, [code]);

  const handle = handleTouched ? form.handle : suggestHandle(form.name);

  const submit = async (e: Event) => {
    e.preventDefault();
    if (!code) return;
    setErr(null);
    if (!form.name.trim()) return setErr({ field: "name", text: "Enter your name." });
    if (!HANDLE.test(handle))
      return setErr({
        field: "handle",
        text: "Use lowercase letters, digits and dashes (not at the start or end).",
      });
    if (form.password.length < 12)
      return setErr({ field: "password", text: "Use at least 12 characters." });
    setBusy(true);
    try {
      await api.acceptInvite({
        code,
        handle,
        display_name: form.name.trim(),
        password: form.password,
      });
      location.assign("/");
    } catch (e2) {
      setBusy(false);
      if (e2 instanceof ApiError && e2.code === "conflict")
        setErr({ field: "handle", text: `@${handle} is taken. Pick another handle.` });
      else if (e2 instanceof ApiError && e2.code === "not_found")
        setDead(
          "This invite link doesn't work any more. It may have been used, expired or revoked.",
        );
      else
        setErr({ text: e2 instanceof ApiError ? e2.message : "Something went wrong. Try again." });
    }
  };

  const fieldErr = (f: string) =>
    err?.field === f ? (
      <span class="field-err" id={`awiki-err-${f}`}>
        {err.text}
      </span>
    ) : null;

  return (
    <div class="awiki-join">
      <a class="brand" href="/">
        <svg
          width="26"
          height="26"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M4 4h10l6 6v10H4zM14 4v6h6M8 14h8M8 17h5" />
        </svg>
        agent-wiki
      </a>
      <main class="card join-card">
        <h1>Join agent-wiki</h1>
        {dead ? (
          <>
            <p class="notice notice-err" role="alert">
              {dead}
            </p>
            <p class="muted">Ask whoever sent it for a new link.</p>
          </>
        ) : !preview ? (
          <p class="muted">Checking your invite…</p>
        ) : (
          <form class="form" onSubmit={(e) => void submit(e)} noValidate>
            <p>
              {preview.invited_by.display_name} (@{preview.invited_by.handle}) invited you as{" "}
              <strong>{ROLE_TEXT[preview.role]}</strong>. This link works once.
            </p>
            {signedIn && (
              <p class="notice notice-info">
                You're already signed in. Creating an account here signs you in as the new account.
              </p>
            )}
            <label>
              Your name
              <input
                autocomplete="name"
                maxLength={200}
                placeholder="How others see you"
                value={form.name}
                aria-invalid={err?.field === "name"}
                aria-describedby={err?.field === "name" ? "awiki-err-name" : undefined}
                onInput={(e) =>
                  setForm({ ...form, name: (e.currentTarget as HTMLInputElement).value })
                }
              />
              {fieldErr("name")}
            </label>
            <label>
              Handle
              <span class="prefixed">
                <span aria-hidden="true">@</span>
                <input
                  autocomplete="username"
                  maxLength={64}
                  value={handle}
                  aria-invalid={err?.field === "handle"}
                  aria-describedby={
                    err?.field === "handle" ? "awiki-err-handle" : "awiki-handle-help"
                  }
                  onInput={(e) => {
                    setHandleTouched(true);
                    setForm({
                      ...form,
                      handle: (e.currentTarget as HTMLInputElement).value.toLowerCase(),
                    });
                  }}
                />
              </span>
              {fieldErr("handle") ?? (
                <span class="muted" id="awiki-handle-help">
                  Lowercase letters, digits and dashes. It can't change later.
                </span>
              )}
            </label>
            <label>
              Password
              <input
                type="password"
                autocomplete="new-password"
                placeholder="At least 12 characters"
                value={form.password}
                aria-invalid={err?.field === "password"}
                aria-describedby={err?.field === "password" ? "awiki-err-password" : undefined}
                onInput={(e) =>
                  setForm({ ...form, password: (e.currentTarget as HTMLInputElement).value })
                }
              />
              {fieldErr("password")}
            </label>
            {err && !err.field && (
              <p class="notice notice-err" role="alert">
                {err.text}
              </p>
            )}
            <button type="submit" class="btn btn-primary btn-wide" disabled={busy}>
              {busy ? "Creating account…" : "Create account"}
            </button>
          </form>
        )}
      </main>
    </div>
  );
}
