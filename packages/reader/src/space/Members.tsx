import { useState } from "preact/hooks";
import { Cli, date, message, Notice, Section, useList } from "../account/ui.js";
import { Avatar } from "../home/Avatar.js";
import { type Member, spaceApi } from "./api.js";
import type { SpaceInfo, SpaceRole } from "./input.js";

const ROLES: { id: SpaceRole; label: string; help: string }[] = [
  { id: "viewer", label: "Viewer", help: "reads every page" },
  { id: "editor", label: "Editor", help: "also publishes and edits" },
  { id: "admin", label: "Admin", help: "also manages pages, folders and members" },
];
const roleLabel = (r: SpaceRole) => ROLES.find((x) => x.id === r)?.label ?? r;

/** Members of a team space: admins add, change and remove; others read (D26, D35). */
export function Members(props: { space: SpaceInfo; canManage: boolean; me: string }) {
  const s = props.space;
  const list = useList(() => spaceApi.members(s.name));
  const [who, setWho] = useState("");
  const [role, setRole] = useState<SpaceRole>("editor");
  const [note, setNote] = useState<{ ok?: string; err?: string }>({});
  const [busy, setBusy] = useState(false);
  const rows = list.rows;
  const admins = rows?.filter((m) => m.role === "admin").length ?? 0;
  const lastAdmin = (m: Member) => m.role === "admin" && admins <= 1;

  if (s.kind === "personal") {
    return (
      <Section title="No members">
        <p class="desc">
          A personal space has no members: only its owner sees its private pages. Share single
          pages, or create a team space to work with others.
        </p>
      </Section>
    );
  }

  const run = async (f: () => Promise<string>) => {
    setBusy(true);
    setNote({});
    try {
      setNote({ ok: await f() });
      await list.reload();
    } catch (err) {
      setNote({ err: message(err) });
    } finally {
      setBusy(false);
    }
  };

  const add = (e: Event) => {
    e.preventDefault();
    const handle = who.trim().replace(/^@/, "");
    if (!handle) return;
    void run(async () => {
      const m = await spaceApi.setMember(s.name, handle, role);
      setWho("");
      return `@${m.user.handle} is now ${roleLabel(m.role).toLowerCase()}.`;
    });
  };

  const change = (m: Member, r: SpaceRole) =>
    void run(async () => {
      await spaceApi.setMember(s.name, m.user.handle, r);
      return `@${m.user.handle} is now ${roleLabel(r).toLowerCase()}.`;
    });

  const remove = (m: Member) => {
    if (m.user.handle === props.me) {
      void run(async () => {
        await spaceApi.removeMember(s.name, m.user.handle);
        location.assign("/");
        return "You left the space.";
      });
      return;
    }
    void run(async () => {
      await spaceApi.removeMember(s.name, m.user.handle);
      return `Removed @${m.user.handle}.`;
    });
  };

  return (
    <Section
      title="People in this space"
      desc="Members can open every page in this space, private ones included. People outside it only see pages shared with them."
    >
      {props.canManage && (
        <form class="member-add" onSubmit={add}>
          <label>
            Add someone
            <span class="handle-input">
              <span aria-hidden="true">@</span>
              <input
                value={who}
                maxLength={64}
                placeholder="handle"
                autocapitalize="none"
                spellcheck={false}
                onInput={(e) => setWho((e.currentTarget as HTMLInputElement).value)}
              />
            </span>
          </label>
          <label>
            Role
            <select
              value={role}
              onChange={(e) => setRole((e.currentTarget as HTMLSelectElement).value as SpaceRole)}
            >
              {ROLES.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.label}
                </option>
              ))}
            </select>
          </label>
          <button type="submit" class="btn btn-primary" disabled={busy || !who.trim()}>
            Add
          </button>
        </form>
      )}
      <ul class="role-help">
        {ROLES.map((r) => (
          <li key={r.id}>
            <strong>{r.label}</strong> {r.help}
          </li>
        ))}
      </ul>
      {note.ok && <Notice kind="ok">{note.ok}</Notice>}
      {(note.err || list.err) && <Notice kind="err">{note.err ?? list.err}</Notice>}
      {rows === null ? (
        <p class="muted">Loading…</p>
      ) : (
        <div class="table-box">
          <table class="t members">
            <thead>
              <tr>
                <th scope="col">Person</th>
                <th scope="col">Role</th>
                <th scope="col">Added</th>
                {props.canManage && (
                  <th scope="col">
                    <span class="sr-only">Actions</span>
                  </th>
                )}
              </tr>
            </thead>
            <tbody>
              {rows.map((m) => (
                <tr key={m.user.handle}>
                  <td>
                    <span class="person">
                      <Avatar
                        name={m.user.display_name}
                        handle={m.user.handle}
                        url={m.user.avatar_url}
                        size={28}
                      />
                      <span>
                        <strong>{m.user.display_name}</strong>
                        <span class="muted"> @{m.user.handle}</span>
                      </span>
                    </span>
                  </td>
                  <td>
                    {props.canManage && !lastAdmin(m) ? (
                      <select
                        aria-label={`Role of @${m.user.handle}`}
                        value={m.role}
                        disabled={busy}
                        onChange={(e) =>
                          change(m, (e.currentTarget as HTMLSelectElement).value as SpaceRole)
                        }
                      >
                        {ROLES.map((r) => (
                          <option key={r.id} value={r.id}>
                            {r.label}
                          </option>
                        ))}
                      </select>
                    ) : (
                      roleLabel(m.role)
                    )}
                  </td>
                  <td class="muted">
                    {m.added_by.handle === m.user.handle
                      ? `Created the space · ${date(m.added_at)}`
                      : `by ${m.added_by.display_name} · ${date(m.added_at)}`}
                  </td>
                  {props.canManage && (
                    <td class="actions">
                      {lastAdmin(m) ? (
                        <span class="muted" title="Make someone else admin first">
                          Last admin
                        </span>
                      ) : (
                        <button
                          type="button"
                          class="btn btn-quiet btn-danger"
                          disabled={busy}
                          onClick={() => remove(m)}
                        >
                          {m.user.handle === props.me ? "Leave" : "Remove"}
                        </button>
                      )}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {props.canManage && (
        <Cli cmd={`awiki space members ${s.name} --add <handle> --role editor`} />
      )}
    </Section>
  );
}
