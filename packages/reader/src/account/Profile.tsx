import { useRef, useState } from "preact/hooks";
import { Avatar } from "../home/Avatar.js";
import { ApiError, api, squareImage } from "./api.js";
import type { AccountMe } from "./input.js";
import { message, Notice, Section } from "./ui.js";

// ── Profile ─────────────────────────────────────────────────────────────────

export function Profile({ me, onMe }: { me: AccountMe; onMe: (m: AccountMe) => void }) {
  const [name, setName] = useState(me.display_name);
  const [nameState, setNameState] = useState<{ ok?: string; err?: string }>({});
  const [picState, setPicState] = useState<{ ok?: string; err?: string; busy?: boolean }>({});
  const [pw, setPw] = useState({ current: "", next: "" });
  const [pwState, setPwState] = useState<{ ok?: string; err?: string; busy?: boolean }>({});
  const file = useRef<HTMLInputElement>(null);

  const saveName = async (e: Event) => {
    e.preventDefault();
    setNameState({});
    try {
      const r = await api.setName(name.trim());
      onMe({ ...me, display_name: r.user.display_name });
      setNameState({ ok: "Saved." });
    } catch (err) {
      setNameState({ err: message(err) });
    }
  };

  const upload = async (f: File | undefined) => {
    if (!f) return;
    setPicState({ busy: true });
    try {
      if (!/^image\/(png|jpeg|webp|gif)$/.test(f.type))
        throw new ApiError("invalid_argument", "Choose a PNG, JPEG or WebP image.", null);
      const r = await api.setAvatar(await squareImage(f));
      onMe({ ...me, avatar_url: r.user.avatar_url ?? null });
      setPicState({ ok: "Picture updated." });
    } catch (err) {
      setPicState({
        err:
          err instanceof ApiError ? err.message : "That image couldn't be read. Try another one.",
      });
    } finally {
      if (file.current) file.current.value = "";
    }
  };

  const removePic = async () => {
    setPicState({ busy: true });
    try {
      await api.removeAvatar();
      onMe({ ...me, avatar_url: null });
      setPicState({ ok: "Picture removed." });
    } catch (err) {
      setPicState({ err: message(err) });
    }
  };

  const savePw = async (e: Event) => {
    e.preventDefault();
    if (pw.next.length < 12) {
      setPwState({ err: "The new password must be at least 12 characters." });
      return;
    }
    setPwState({ busy: true });
    try {
      await api.setPassword(pw.current, pw.next);
      setPw({ current: "", next: "" });
      setPwState({ ok: "Password changed. Your other browsers were signed out." });
    } catch (err) {
      setPwState({ err: message(err) });
    }
  };

  return (
    <>
      <Section title="Picture">
        <div class="pic-row">
          <Avatar name={me.display_name} handle={me.handle} url={me.avatar_url} size={72} />
          <div class="pic-actions">
            <input
              ref={file}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              class="sr-only"
              id="awiki-pic-file"
              onChange={(e) => void upload((e.currentTarget as HTMLInputElement).files?.[0])}
            />
            <label for="awiki-pic-file" class="btn">
              Upload picture
            </label>
            {me.avatar_url && (
              <button type="button" class="btn btn-quiet" onClick={() => void removePic()}>
                Remove
              </button>
            )}
            <span class="muted">PNG, JPEG or WebP. We crop it to a square.</span>
          </div>
        </div>
        {picState.busy && <p class="muted">Uploading…</p>}
        {picState.ok && <Notice kind="ok">{picState.ok}</Notice>}
        {picState.err && <Notice kind="err">{picState.err}</Notice>}
      </Section>

      <Section title="Name and handle">
        <form class="form" onSubmit={(e) => void saveName(e)}>
          <label>
            Display name
            <input
              value={name}
              maxLength={200}
              autocomplete="name"
              onInput={(e) => setName((e.currentTarget as HTMLInputElement).value)}
            />
          </label>
          <label>
            Handle
            <input value={`@${me.handle}`} readOnly aria-describedby="awiki-handle-note" />
            <span class="muted" id="awiki-handle-note">
              Handles can't change: they are part of your pages' addresses.
            </span>
          </label>
          <div>
            <button
              type="submit"
              class="btn btn-primary"
              disabled={!name.trim() || name.trim() === me.display_name}
            >
              Save
            </button>
          </div>
          {nameState.ok && <Notice kind="ok">{nameState.ok}</Notice>}
          {nameState.err && <Notice kind="err">{nameState.err}</Notice>}
        </form>
      </Section>

      <Section
        title="Password"
        desc="Changing it signs out your other browsers. Agent tokens keep working."
      >
        <form class="form" onSubmit={(e) => void savePw(e)}>
          <label>
            Current password
            <input
              type="password"
              autocomplete="current-password"
              value={pw.current}
              onInput={(e) =>
                setPw({ ...pw, current: (e.currentTarget as HTMLInputElement).value })
              }
            />
          </label>
          <label>
            New password
            <input
              type="password"
              autocomplete="new-password"
              minLength={12}
              placeholder="At least 12 characters"
              value={pw.next}
              onInput={(e) => setPw({ ...pw, next: (e.currentTarget as HTMLInputElement).value })}
            />
          </label>
          <div>
            <button
              type="submit"
              class="btn btn-primary"
              disabled={pwState.busy || !pw.current || !pw.next}
            >
              Change password
            </button>
          </div>
          {pwState.ok && <Notice kind="ok">{pwState.ok}</Notice>}
          {pwState.err && <Notice kind="err">{pwState.err}</Notice>}
        </form>
      </Section>
    </>
  );
}
