/** The "Agents and tokens" and "Signed-in browsers" tabs. */
import { useState } from "preact/hooks";
import { api, describeAgent, type SessionRow, type TokenRow } from "./api.js";
import { Cli, date, message, Notice, Section, useList, when } from "./ui.js";

export function Tokens({ origin }: { origin: string }) {
  const { rows, err, setErr, reload } = useList(api.tokens);
  const active = (rows ?? []).filter(
    (t) => t.revoked_at === null && (t.expires_at ?? Infinity) > Date.now(),
  );
  const revoke = async (t: TokenRow) => {
    try {
      await api.revokeToken(t.id);
      await reload();
    } catch (e) {
      setErr(message(e));
    }
  };
  return (
    <Section
      title="Agents and tokens"
      desc="Every CLI, agent or script that signed in as you. Revoke one to cut it off straight away."
    >
      <p class="cli">
        <span>Connect an agent:</span> <code>{`awiki login ${origin}`}</code>
      </p>
      {err && <Notice kind="err">{err}</Notice>}
      {rows === null ? (
        <p class="muted">Loading…</p>
      ) : active.length === 0 ? (
        <p class="empty">No agents are signed in.</p>
      ) : (
        <div class="table-box">
          <table class="t">
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">Can</th>
                <th scope="col">Last used</th>
                <th scope="col">Expires</th>
                <th scope="col">
                  <span class="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {active.map((t) => (
                <tr key={t.id}>
                  <td>
                    <strong>{t.name}</strong>
                    <span class="sub">{t.space ? `only ${t.space.name}` : t.id}</span>
                  </td>
                  <td>{t.scopes.join(", ")}</td>
                  <td>{when(t.last_used_at)}</td>
                  <td>{t.expires_at === null ? "Never" : date(t.expires_at)}</td>
                  <td class="actions">
                    <button type="button" class="btn btn-danger" onClick={() => void revoke(t)}>
                      Revoke
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <Cli cmd="awiki token ls · awiki token revoke <tk_…>" />
    </Section>
  );
}

export function Browsers() {
  const { rows, err, setErr, reload } = useList(api.sessions);
  const [ok, setOk] = useState<string | null>(null);
  const end = async (s: SessionRow) => {
    try {
      await api.endSession(s.id);
      if (s.current) location.assign("/login");
      else await reload();
    } catch (e) {
      setErr(message(e));
    }
  };
  const endOthers = async () => {
    try {
      const r = await api.endOtherSessions();
      setOk(
        r.ended === 1 ? "Signed out 1 other browser." : `Signed out ${r.ended} other browsers.`,
      );
      await reload();
    } catch (e) {
      setErr(message(e));
    }
  };
  const others = (rows ?? []).filter((s) => !s.current).length;
  return (
    <Section title="Signed-in browsers" desc="Where your account is signed in on the web.">
      {err && <Notice kind="err">{err}</Notice>}
      {ok && <Notice kind="ok">{ok}</Notice>}
      {rows === null ? (
        <p class="muted">Loading…</p>
      ) : (
        <ul class="sessions">
          {rows.map((s) => (
            <li key={s.id}>
              <div>
                <strong>{describeAgent(s.user_agent)}</strong>
                {s.current && <span class="badge">This browser</span>}
                <span class="sub">
                  Active {when(s.last_seen_at ?? s.created_at)} · signed in {date(s.created_at)}
                </span>
              </div>
              <button type="button" class="btn" onClick={() => void end(s)}>
                Sign out
              </button>
            </li>
          ))}
        </ul>
      )}
      {others > 0 && (
        <button type="button" class="btn btn-danger" onClick={() => void endOthers()}>
          Sign out all other browsers
        </button>
      )}
      <Cli cmd="awiki sessions ls · awiki sessions revoke --all" />
    </Section>
  );
}
