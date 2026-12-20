import { uploadPicture } from "../account/api.js";
import { call } from "../shell/api.js";
import type { SpaceInfo, SpaceRole, Visibility } from "./input.js";

export interface Member {
  user: { handle: string; display_name: string; avatar_url?: string | null };
  role: SpaceRole;
  added_by: { handle: string; display_name: string };
  added_at: number;
}

const base = (name: string) => `/spaces/${encodeURIComponent(name)}`;

export const spaceApi = {
  update: (name: string, body: { title?: string; default_visibility?: Visibility }) =>
    call<SpaceInfo>("PATCH", base(name), body),
  setPicture: (name: string, image: Blob) =>
    uploadPicture<SpaceInfo>(`/api/v1${base(name)}/avatar`, image),
  removePicture: (name: string) => call<void>("DELETE", `${base(name)}/avatar`),
  async members(name: string): Promise<Member[]> {
    const out: Member[] = [];
    let cursor: string | null = null;
    do {
      const page: { items: Member[]; next_cursor: string | null } = await call(
        "GET",
        `${base(name)}/members?limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
      );
      out.push(...page.items);
      cursor = page.next_cursor;
    } while (cursor && out.length < 2000);
    return out;
  },
  setMember: (name: string, user: string, role: SpaceRole) =>
    call<Member>("PUT", `${base(name)}/members/${encodeURIComponent(user)}`, { role }),
  removeMember: (name: string, user: string) =>
    call<void>("DELETE", `${base(name)}/members/${encodeURIComponent(user)}`),
};
