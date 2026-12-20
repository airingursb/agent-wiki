import type { Anchor, ReactionName } from "@awiki/core/anchors";
import { call } from "./api.js";

/**
 * Comment calls the shell makes (D32). Like every shell write they run only on
 * a click in the shell, never because of a message from the page (D11).
 * Names and bodies are user-written: render as text.
 */
export interface Person {
  handle: string;
  display_name: string;
  avatar_url?: string | null;
}

export interface Comment {
  id: string;
  thread_id: string;
  parent_id: string | null;
  author: Person;
  body: string;
  reactions: { name: string; count: number; mine: boolean }[];
  created_at: number;
  edited_at: number | null;
  deleted: boolean;
}

export interface Thread extends Comment {
  anchor: Anchor;
  anchor_version?: { id: string; number: number };
  state: "open" | "resolved";
  resolved: { by: Person; note: string | null; at: number } | null;
  replies: Comment[];
}

const enc = encodeURIComponent;

/** Every thread on a page, oldest first (pages of 200, up to 2,000). */
export async function listThreads(pageId: string): Promise<Thread[]> {
  const out: Thread[] = [];
  let cursor = "";
  do {
    const page = await call<{ items: Thread[]; next_cursor: string | null }>(
      "GET",
      `/pages/${enc(pageId)}/comments?limit=200${cursor ? `&cursor=${enc(cursor)}` : ""}`,
    );
    out.push(...page.items);
    cursor = page.next_cursor ?? "";
  } while (cursor && out.length < 2000);
  return out;
}

export function postComment(
  pageId: string,
  body: { body: string; anchor?: Anchor; version?: string; parent_id?: string },
) {
  return call<Comment & Partial<Thread>>("POST", `/pages/${enc(pageId)}/comments`, body);
}

export function editComment(id: string, body: string) {
  return call<Comment>("PATCH", `/comments/${enc(id)}`, { body });
}

export function deleteComment(id: string): Promise<void> {
  return call("DELETE", `/comments/${enc(id)}`);
}

export function setThreadState(id: string, resolve: boolean, note?: string) {
  return call<Thread>(
    "POST",
    `/comments/${enc(id)}/${resolve ? "resolve" : "reopen"}`,
    resolve && note ? { note } : {},
  );
}

export function react(id: string, name: ReactionName, on: boolean): Promise<void> {
  return call(on ? "PUT" : "DELETE", `/comments/${enc(id)}/reactions/${enc(name)}`);
}
