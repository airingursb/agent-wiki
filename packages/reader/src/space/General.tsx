import { useRef, useState } from "preact/hooks";
import { ApiError, squareImage } from "../account/api.js";
import { Cli, message, Notice, Section } from "../account/ui.js";
import { Avatar } from "../home/Avatar.js";
import { spaceApi } from "./api.js";
import type { SpaceInfo, Visibility } from "./input.js";

const VIS: { id: Visibility; label: string; help: string }[] = [
  { id: "private", label: "Space members only", help: "People outside the space need a share." },
  {
    id: "internal",
    label: "Everyone signed in",
    help: "Anyone with an account on this wiki can open it.",
  },
  {
    id: "public",
    label: "Anyone with the link",
    help: "No sign-in needed. For pages meant to go outside.",
  },
];

type State = { ok?: string; err?: string; busy?: boolean };

/** General: picture, title and the default visibility of new pages (D35). */
export function General(props: {
  space: SpaceInfo;
  canManage: boolean;
  onSpace: (s: SpaceInfo) => void;
}) {
  const s = props.space;
  const team = s.kind === "team";
  const [title, setTitle] = useState(s.title);
  const [vis, setVis] = useState<Visibility>(s.default_visibility);
  const [form, setForm] = useState<State>({});
  const [pic, setPic] = useState<State>({});
  const file = useRef<HTMLInputElement>(null);
  const ro = !props.canManage;

  const save = async (e: Event) => {
    e.preventDefault();
    const body: { title?: string; default_visibility?: Visibility } = {};
    if (team && title.trim() !== s.title) body.title = title.trim();
    if (vis !== s.default_visibility) body.default_visibility = vis;
    if (!body.title && !body.default_visibility) {
      setForm({ ok: "Nothing to save." });
      return;
    }
    if (body.title === "") {
      setForm({ err: "Give the space a title." });
      return;
    }
    setForm({ busy: true });
    try {
      props.onSpace(await spaceApi.update(s.name, body));
      setForm({ ok: "Saved." });
    } catch (err) {
      setForm({ err: message(err) });
    }
  };

  const upload = async (f: File | undefined) => {
    if (!f) return;
    setPic({ busy: true });
    try {
      if (!/^image\/(png|jpeg|webp|gif)$/.test(f.type))
        throw new ApiError("invalid_argument", "Choose a PNG, JPEG or WebP image.", null);
      props.onSpace(await spaceApi.setPicture(s.name, await squareImage(f)));
      setPic({ ok: "Picture updated." });
    } catch (err) {
      setPic({
        err:
          err instanceof ApiError ? err.message : "That image couldn't be read. Try another one.",
      });
    } finally {
      if (file.current) file.current.value = "";
    }
  };

  const removePic = async () => {
    setPic({ busy: true });
    try {
      await spaceApi.removePicture(s.name);
      props.onSpace({ ...s, avatar_url: null });
      setPic({ ok: "Picture removed." });
    } catch (err) {
      setPic({ err: message(err) });
    }
  };

  return (
    <>
      <Section
        title="Picture"
        desc={
          team
            ? "Shown next to the space in the sidebar."
            : "A personal space shows its owner's profile picture."
        }
      >
        <div class="pic-row">
          <Avatar name={s.title} handle={s.name} url={s.avatar_url} size={72} square={team} />
          <div class="pic-actions">
            {team && !ro && (
              <>
                <input
                  ref={file}
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  class="sr-only"
                  id="awiki-space-pic"
                  onChange={(e) => void upload((e.currentTarget as HTMLInputElement).files?.[0])}
                />
                <label for="awiki-space-pic" class="btn">
                  Upload picture
                </label>
                {s.avatar_url && (
                  <button type="button" class="btn btn-quiet" onClick={() => void removePic()}>
                    Remove
                  </button>
                )}
                <span class="muted">PNG, JPEG or WebP. We crop it to a square.</span>
              </>
            )}
            {!team && (
              <a class="btn" href="/account#profile">
                Change your picture
              </a>
            )}
          </div>
        </div>
        {pic.busy && <p class="muted">Uploading…</p>}
        {pic.ok && <Notice kind="ok">{pic.ok}</Notice>}
        {pic.err && <Notice kind="err">{pic.err}</Notice>}
      </Section>

      <Section title="Details">
        <form class="form" onSubmit={(e) => void save(e)}>
          <label>
            Title
            <input
              value={team ? title : s.owner.display_name}
              maxLength={200}
              readOnly={ro || !team}
              aria-describedby="awiki-space-title-note"
              onInput={(e) => setTitle((e.currentTarget as HTMLInputElement).value)}
            />
            <span class="muted" id="awiki-space-title-note">
              {team
                ? "Shown in the sidebar and on pages in this space."
                : "A personal space is named after you; change your name in your account."}
            </span>
          </label>
          <label>
            Name
            <input value={s.name} readOnly aria-describedby="awiki-space-name-note" />
            <span class="muted" id="awiki-space-name-note">
              Names can't change: they are part of page addresses like awiki://{s.name}/…
            </span>
          </label>
          <fieldset class="vis-options" disabled={ro}>
            <legend>New pages start as</legend>
            {VIS.map((o) => (
              <label key={o.id} class={`vis-option${vis === o.id ? " on" : ""}`}>
                <input
                  type="radio"
                  name="vis"
                  value={o.id}
                  checked={vis === o.id}
                  onChange={() => setVis(o.id)}
                />
                <span>
                  <strong>{o.label}</strong>
                  <span class="muted">{o.help}</span>
                </span>
              </label>
            ))}
            <span class="muted">
              Agents can still choose per page with <code>awiki publish --visibility</code>.
            </span>
          </fieldset>
          {!ro && (
            <div>
              <button type="submit" class="btn btn-primary" disabled={form.busy}>
                Save
              </button>
            </div>
          )}
          {form.ok && <Notice kind="ok">{form.ok}</Notice>}
          {form.err && <Notice kind="err">{form.err}</Notice>}
        </form>
        {!ro && (
          <Cli
            cmd={`awiki space set ${s.name}${team ? ` --title "${s.title.replace(/["\\$`]/g, "")}"` : ""} --default-visibility ${vis}`}
          />
        )}
      </Section>
    </>
  );
}
