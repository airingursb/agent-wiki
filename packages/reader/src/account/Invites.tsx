/** The "Invite people" tab, for admins (D30). */
import { useState } from "preact/hooks";
import { api, type InviteRow } from "./api.js";
import { Cli, date, message, Notice, Section, useList } from "./ui.js";

const STATE_LABEL: Record<InviteRow["state"], string> = {
  open: "Waiting",
  used: "Joined",
  expired: "Expired",
  revoked: "Revoked",
};

export function Invites() {
  const { rows, err, setErr, reload } = useList(api.invites);
  const [form, setForm] = useState({ role: "member" as InviteRow["role"], days: 7, note: "" });
  const [link, setLink] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const create = async (e: Event) => {
    e.preventDefault();
    try {
      const r = await api.createInvite(form.role, form.days, form.note);
      setLink(r.url);
      setCopied(false);
      setForm({ ...form, note: "" });
      await reload();
    } catch (e2) {
      setErr(message(e2));
    }
  };
  const copy = async () => {
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };
  const revoke = async (i: InviteRow) => {
    try {
      await api.revokeInvite(i.id);
      await reload();
    } catch (e) {
      setErr(message(e));
    }
  };
  return (
    <Section
      title="Invite people"
      desc="An invite link works once. Whoever opens it picks their own handle and password."
    >
      <form class="invite-form" onSubmit={(e) => void create(e)}>
        <label>
          Role
          <select
            value={form.role}
            onChange={(e) =>
              setForm({
                ...form,
                role: (e.currentTarget as HTMLSelectElement).value as InviteRow["role"],
              })
            }
          >
            <option value="member">Member</option>
            <option value="visitor">Visitor (no internal pages)</option>
            <option value="admin">Admin</option>
          </select>
        </label>
        <label>
          Expires in
          <select
            value={String(form.days)}
            onChange={(e) =>
              setForm({ ...form, days: Number((e.currentTarget as HTMLSelectElement).value) })
            }
          >
            <option value="1">1 day</option>
            <option value="7">7 days</option>
            <option value="30">30 days</option>
          </select>
        </label>
        <label class="grow">
          Note (only admins see it)
          <input
            maxLength={200}
            placeholder="Who it's for"
            value={form.note}
            onInput={(e) => setForm({ ...form, note: (e.currentTarget as HTMLInputElement).value })}
          />
        </label>
        <button type="submit" class="btn btn-primary">
          Create invite link
        </button>
      </form>
      {link && (
        <div class="new-link" role="status">
          <p>
            <strong>Copy this link now.</strong> It isn't shown again.
          </p>
          <div class="copy-row">
            <input
              readOnly
              value={link}
              aria-label="Invite link"
              onFocus={(e) => (e.currentTarget as HTMLInputElement).select()}
            />
            <button type="button" class="btn" onClick={() => void copy()}>
              {copied ? "Copied" : "Copy"}
            </button>
          </div>
        </div>
      )}
      {err && <Notice kind="err">{err}</Notice>}
      {rows === null ? (
        <p class="muted">Loading…</p>
      ) : rows.length === 0 ? (
        <p class="empty">No invites yet.</p>
      ) : (
        <div class="table-box">
          <table class="t">
            <thead>
              <tr>
                <th scope="col">For</th>
                <th scope="col">Role</th>
                <th scope="col">Status</th>
                <th scope="col">Expires</th>
                <th scope="col">
                  <span class="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((i) => (
                <tr key={i.id}>
                  <td>
                    <strong>{i.note ?? "—"}</strong>
                    <span class="sub">by @{i.created_by.handle}</span>
                  </td>
                  <td>{i.role}</td>
                  <td>
                    <span class={`state state-${i.state}`}>{STATE_LABEL[i.state]}</span>
                    {i.used_by && <span class="sub">@{i.used_by.handle}</span>}
                  </td>
                  <td>{date(i.expires_at)}</td>
                  <td class="actions">
                    {i.state === "open" && (
                      <button type="button" class="btn btn-danger" onClick={() => void revoke(i)}>
                        Revoke
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <Cli cmd="awiki invite create --role member --expires 7d" />
    </Section>
  );
}
