import { useEffect, useState } from "preact/hooks";
import { Avatar } from "../home/Avatar.js";
import { ICONS, Icon } from "../home/icons.js";
import { General } from "./General.js";
import type { SpaceInput } from "./input.js";
import { Members } from "./Members.js";

/**
 * Space settings (design: "空间设置", D35). Anyone who can see the space reads
 * it; only its admins (and deployment admins) get the controls. The API
 * checks every change again.
 */
export type Tab = "general" | "members";

export function tabFromHash(hash: string): Tab {
  return hash === "#members" ? "members" : "general";
}

export function SpaceSettings(props: SpaceInput) {
  const [space, setSpace] = useState(props.space);
  const [tab, setTab] = useState<Tab>(() => tabFromHash(location.hash));
  useEffect(() => {
    const on = () => setTab(tabFromHash(location.hash));
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  const team = space.kind === "team";
  const label = team ? space.title : space.name;
  const { me } = props;
  const roleNote = props.can_manage
    ? space.my_role === "admin" || !team
      ? team
        ? "You're an admin of this space."
        : "This is your personal space."
      : "You can change this space as a deployment admin."
    : `You're ${space.my_role === "editor" ? "an editor" : "a viewer"} here. Only its admins can change these settings.`;

  return (
    <div class="awiki-home awiki-account-page awiki-space-page">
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
        <a class="me" href="/account" aria-label="Your account">
          <Avatar name={me.display_name} handle={me.handle} url={me.avatar_url} />
        </a>
      </header>
      <div class="awiki-home-body">
        <nav class="awiki-home-nav" aria-label="Space settings">
          <div class="who">
            <Avatar
              name={label}
              handle={space.name}
              url={space.avatar_url}
              size={40}
              square={team}
            />
            <div>
              <strong class="who-name">{label}</strong>
              <span class="who-meta">
                {space.name} · {team ? "Team space" : "Personal space"}
              </span>
            </div>
          </div>
          <ul>
            <li>
              <a
                href="#general"
                class={tab === "general" ? "on" : undefined}
                aria-current={tab === "general" ? "page" : undefined}
              >
                <Icon d={ICONS.gear} />
                General
              </a>
            </li>
            <li>
              <a
                href="#members"
                class={tab === "members" ? "on" : undefined}
                aria-current={tab === "members" ? "page" : undefined}
              >
                <Icon d={ICONS.team} />
                Members
              </a>
            </li>
          </ul>
        </nav>
        <main class="awiki-home-main account-main">
          <h1>{tab === "general" ? "General" : "Members"}</h1>
          <p class="role-note">{roleNote}</p>
          {tab === "general" ? (
            <General space={space} canManage={props.can_manage} onSpace={setSpace} />
          ) : (
            <Members space={space} canManage={props.can_manage} me={me.handle} />
          )}
        </main>
      </div>
    </div>
  );
}
