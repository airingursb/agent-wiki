import { useEffect, useState } from "preact/hooks";
import { Avatar } from "../home/Avatar.js";
import { Browsers, Tokens } from "./Access.js";
import { api } from "./api.js";
import { Invites } from "./Invites.js";
import type { AccountMe } from "./input.js";
import { Profile } from "./Profile.js";

/**
 * The account center (design: "个人中心", D30, D33). Every change goes through
 * the API, which checks permissions again; this page only shows what it gets.
 */
export type Tab = "profile" | "tokens" | "browsers" | "invites";

const TABS: { id: Tab; label: string; admin?: boolean }[] = [
  { id: "profile", label: "Profile" },
  { id: "tokens", label: "Agents and tokens" },
  { id: "browsers", label: "Signed-in browsers" },
  { id: "invites", label: "Invite people", admin: true },
];

export function tabFromHash(hash: string, admin: boolean): Tab {
  const t = TABS.find((x) => `#${x.id}` === hash);
  return t && (!t.admin || admin) ? t.id : "profile";
}

// ── Page ───────────────────────────────────────────────────────────────────

export function Account(props: { me: AccountMe; admin: boolean; origin: string }) {
  const [me, setMe] = useState(props.me);
  const [tab, setTab] = useState<Tab>(() => tabFromHash(location.hash, props.admin));
  useEffect(() => {
    const on = () => setTab(tabFromHash(location.hash, props.admin));
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, [props.admin]);
  const out = async () => {
    try {
      await api.signOut();
    } finally {
      location.assign("/login");
    }
  };
  return (
    <div class="awiki-home awiki-account-page">
      <header class="awiki-home-bar">
        <a class="brand" href="/">
          <svg
            width="22"
            height="22"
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
        <a class="back" href="/">
          ← All pages
        </a>
        <span class="me">
          <Avatar name={me.display_name} handle={me.handle} url={me.avatar_url} />
        </span>
      </header>
      <div class="awiki-home-body">
        <nav class="awiki-home-nav" aria-label="Account">
          <div class="who">
            <Avatar name={me.display_name} handle={me.handle} url={me.avatar_url} size={40} />
            <div>
              <strong class="who-name">{me.display_name}</strong>
              <span class="who-meta">
                @{me.handle}
                {me.role === "admin" ? " · Admin" : me.role === "visitor" ? " · Visitor" : ""}
              </span>
            </div>
          </div>
          <ul>
            {TABS.filter((t) => !t.admin || props.admin).map((t) => (
              <li key={t.id}>
                <a
                  href={`#${t.id}`}
                  class={tab === t.id ? "on" : undefined}
                  aria-current={tab === t.id ? "page" : undefined}
                >
                  {t.label}
                </a>
              </li>
            ))}
          </ul>
          <button type="button" class="signout" onClick={() => void out()}>
            Sign out
          </button>
        </nav>
        <main class="awiki-home-main account-main">
          <h1>{TABS.find((t) => t.id === tab)?.label}</h1>
          {tab === "profile" && <Profile me={me} onMe={setMe} />}
          {tab === "tokens" && <Tokens origin={props.origin} />}
          {tab === "browsers" && <Browsers />}
          {tab === "invites" && props.admin && <Invites />}
        </main>
      </div>
    </div>
  );
}
