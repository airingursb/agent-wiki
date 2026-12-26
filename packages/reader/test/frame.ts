import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach } from "vitest";
import { DEFAULT_DISPLAY } from "../src/display.js";
import type { ShellInput } from "../src/input.js";
import { App } from "../src/shell/App.js";

/** The shell with a fake page in its frame and a fake API, for tests in happy-dom. */

export const PAGE = "pg_7f3k2m9qx0ab";
export const alice = { handle: "alice", display_name: "Alice" };

export const input: ShellInput = {
  page: { id: PAGE, title: "Report", address: "awiki://alice/q4", visibility: "internal" },
  version: {
    id: "v_bbbbbbbbbbbb",
    number: 4,
    created_at: 1_766_000_000_000,
    author: alice,
    kind: "html",
  },
  content_url: "https://content.example.net/c/pass/index.html",
  display: DEFAULT_DISPLAY,
  share: null,
  viewer: { me: alice, can_comment: true, can_edit: true, can_manage: true },
};

export type Call = { method: string; path: string; body: unknown };
export type Answer = { status?: number; body?: unknown } | undefined;

const roots: HTMLElement[] = [];
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const root of roots.splice(0)) {
    act(() => render(null, root));
    root.remove();
  }
});

/** Answers from `route`; anything else is an empty list. Notifications aren't recorded. */
export function fakeApi(route: (c: Call) => Answer = () => undefined): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    const call = {
      method: init.method ?? "GET",
      path: url.replace(/^\/api\/v1/, ""),
      body: init.body ? JSON.parse(init.body as string) : undefined,
    };
    if (!call.path.startsWith("/notifications")) calls.push(call);
    const a = route(call) ?? { body: { items: [], next_cursor: null, unread: 0 } };
    const status = a.status ?? 200;
    return new Response(status === 204 ? null : JSON.stringify(a.body), { status });
  }) as typeof fetch;
  return calls;
}

export const flush = (ms = 0) =>
  act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });

export function mountNode(node: preact.ComponentChild): HTMLElement {
  const root = document.createElement("div");
  document.body.appendChild(root);
  roots.push(root);
  act(() => render(node, root));
  return root;
}

export async function mountApp(i: ShellInput = input) {
  const root = mountNode(h(App, { input: i }));
  await flush();
  const iframe = root.querySelector(".awiki-frame iframe") as HTMLIFrameElement;
  const sent: Record<string, unknown>[] = [];
  const frameWin = { postMessage: (m: Record<string, unknown>) => sent.push(m) };
  Object.defineProperty(iframe, "contentWindow", { value: frameWin });
  const fromPage = (data: Record<string, unknown>) => {
    const ev = new Event("message");
    Object.assign(ev, { data: { awiki: 1, ...data }, source: frameWin });
    act(() => {
      window.dispatchEvent(ev);
    });
  };
  const button = (name: string | RegExp) => {
    const b = [...root.querySelectorAll<HTMLElement>("button, a")].find((x) => {
      const label = x.getAttribute("aria-label") ?? x.textContent?.replace(/\s+/g, " ").trim();
      return typeof name === "string" ? label === name : name.test(label ?? "");
    });
    if (!b) throw new Error(`no button ${name} in: ${root.textContent}`);
    return b as HTMLButtonElement;
  };
  const click = (name: string | RegExp) => act(() => button(name).click());
  const key = (k: string) =>
    act(() => {
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true }));
    });
  const last = (type: string) => sent.filter((m) => m.type === type).at(-1);
  return { root, sent, last, fromPage, button, click, key };
}

export async function write(root: HTMLElement, text: string) {
  const area = root.querySelector("textarea") as HTMLTextAreaElement;
  act(() => {
    area.value = text;
    area.dispatchEvent(new Event("input"));
  });
  act(() => (area.closest("form") as HTMLFormElement).requestSubmit());
  await flush();
}
