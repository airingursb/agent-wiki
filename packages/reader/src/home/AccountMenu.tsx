/** The avatar button and its menu in the home page's top bar. */
import { useEffect, useRef, useState } from "preact/hooks";
import { ApiError, signOut } from "../shell/api.js";
import { Avatar } from "./Avatar.js";
import type { HomeInput } from "./input.js";

export function AccountMenu({ me }: { me: HomeInput["me"] }) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [open]);
  const out = async () => {
    try {
      await signOut();
      location.assign("/login");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Couldn't sign out. Try again.");
    }
  };
  return (
    <div class="awiki-account" ref={box}>
      <button
        type="button"
        class="awiki-avatar"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Account: ${me.display_name}`}
        onClick={() => setOpen(!open)}
        onKeyDown={(e) => e.key === "Escape" && setOpen(false)}
      >
        <Avatar name={me.display_name} handle={me.handle} url={me.avatar_url} />
      </button>
      {open && (
        <div class="awiki-account-menu" role="menu">
          <div class="who">
            <strong>{me.display_name}</strong>
            <span class="who-handle">
              @{me.handle}
              {me.role === "admin" ? " · Admin" : ""}
            </span>
          </div>
          {error && <p class="err">{error}</p>}
          <a role="menuitem" href="/account">
            Account settings
          </a>
          <button type="button" role="menuitem" onClick={() => void out()}>
            Sign out
          </button>
        </div>
      )}
    </div>
  );
}
