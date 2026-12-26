/**
 * The local review server's HTTP side (§11.7): the reader shell on one draft,
 * the few API routes the shell uses, and `/review/*` for `awiki review …`.
 *
 * It listens on 127.0.0.1 only, but any website open in the browser can send
 * requests there, and the draft itself runs scripts. A forged note would be an
 * instruction to the agent, so (§16.1):
 * - everything but static files needs the review's key: a cookie for the
 *   browser (set by the printed URL), a bearer token for the CLI;
 * - the Host must be ours (DNS rebinding), and browser writes need our Origin;
 * - the draft is served from another port in a sandbox (hard rule 7).
 */
import { timingSafeEqual } from "node:crypto";
import {
  API_PREFIX,
  AwikiError,
  MAX_ANCHOR_BYTES,
  MAX_COMMENT_BODY,
  parseAnchor,
  toErrorBody,
} from "@awiki/core";
import { type Context, Hono } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { streamSSE } from "hono/streaming";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { contentCsp, injectBridge, markdownDocument } from "../content/app.js";
import { diagrams } from "../diagrams/index.js";
import { appPageHtml, setAppPageHeaders } from "../http/app-page.js";
import { field, jsonBody } from "../http/body.js";
import { escapeHtml, htmlPage } from "../http/html.js";
import type { ShellAssets } from "../http/shell-assets.js";
import { type By, type Notes, PEOPLE } from "./notes.js";

export interface Draft {
  name: string;
  kind: "html" | "md" | "slides";
  title: string;
  body: string;
  changedAt: number;
}

export interface ReviewState {
  file: string;
  startedAt: number;
  key: string;
  /** Names the draft on the content port; the draft can read it, so it is not `key`. */
  contentKey: string;
  appUrl: string;
  contentUrl: string;
  notes: Notes;
  draft: Draft;
  /** The agent session that waits for notes; null until the first `review wait`. */
  owner: string | null;
  bus: Bus;
  assets: ShellAssets;
  stopping: boolean;
  /** Requests and open tabs count as use; an unused review stops itself. */
  seen: () => void;
  stop: () => void;
}

/** In-process events: `page.published`, `comment.created`, … and `stopped`. */
export class Bus {
  private readonly listeners = new Set<(type: string, data: unknown) => void>();
  emit(type: string, data: unknown = {}) {
    for (const l of [...this.listeners]) l(type, data);
  }
  on(listener: (type: string, data: unknown) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

/** One long poll of `review wait`, like `POST /handoffs/watch`. */
const MAX_WAIT_S = 25;
const COOKIE = "awiki_review";

const same = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export function createReviewApp(s: ReviewState): Hono<{ Variables: { by: By } }> {
  const app = new Hono<{ Variables: { by: By } }>();
  const P = API_PREFIX;
  const host = new URL(s.appUrl).host;
  // Cookies are shared by every port of a host; two reviews must not clash.
  const cookie = `${COOKIE}_${new URL(s.appUrl).port}`;

  app.use(async (c, next) => {
    if (c.req.header("host") !== host) return c.text("Wrong host", 421);
    s.seen();
    await next();
  });
  app.get("/_shell/assets/:file", (c) => s.assets.serve(c.req.param("file")));

  app.use(async (c, next) => {
    const bearer = /^Bearer (.+)$/.exec(c.req.header("authorization") ?? "")?.[1];
    if (bearer !== undefined && same(bearer, s.key)) {
      c.set("by", "agent");
      return next();
    }
    const key = c.req.path === "/" ? c.req.query("key") : undefined;
    if (key !== undefined && same(key, s.key)) {
      setCookie(c, cookie, s.key, { httpOnly: true, sameSite: "Strict", path: "/" });
      // Out of the address bar and the history.
      return c.redirect("/", 303);
    }
    if (same(getCookie(c, cookie) ?? "", s.key)) {
      const write = c.req.method !== "GET" && c.req.method !== "HEAD";
      if (!write || c.req.header("origin") === s.appUrl) {
        c.set("by", "you");
        return next();
      }
    }
    if (c.req.path.startsWith(P)) {
      throw new AwikiError("unauthenticated", "This review needs its key.", {
        hint: "Open the address `awiki review status` prints.",
      });
    }
    return htmlPage(
      c,
      "Local review",
      "<h1>Open the review from its link</h1><p>Run <code>awiki review status</code> and open the address it prints.</p>",
      401,
    );
  });

  // ── the page ──
  const version = () => ({
    id: `draft-${s.notes.number}`,
    number: s.notes.number,
    kind: s.draft.kind,
    title: s.draft.title,
    created_at: s.draft.changedAt,
    author: { handle: PEOPLE.you.handle, display_name: s.draft.name },
  });
  const contentUrl = () => `${s.contentUrl}/c/${s.contentKey}/${s.notes.number}/index.html`;

  app.get("/", async (c) => {
    const assets = await s.assets.entry();
    if (!assets) return c.text("The reader is not built. Run `pnpm build`.", 503);
    const { title, ...v } = version();
    setAppPageHeaders(c, { frameSrc: s.contentUrl });
    return c.html(
      appPageHtml({
        title: escapeHtml(title),
        assets,
        inputId: "awiki-shell",
        input: {
          page: { id: s.notes.pageId, title, address: null, visibility: "private" },
          version: v,
          content_url: contentUrl(),
          display: {},
          share: null,
          viewer: { me: PEOPLE.you, can_comment: true, can_edit: true, can_manage: true },
          local: { file: s.draft.name },
        },
      }),
    );
  });

  const page = (c: Context) => {
    if (c.req.param("page_id") !== s.notes.pageId)
      throw new AwikiError("not_found", "This review serves one page only.");
  };
  app.post(`${P}/pages/:page_id/passes`, (c) => {
    page(c);
    return c.json({ url: contentUrl(), version: version() });
  });
  app.get(`${P}/pages/:page_id`, (c) => {
    page(c);
    return c.json({ version: version() });
  });
  app.get(`${P}/pages/:page_id/events`, (c) => {
    page(c);
    return streamSSE(c, async (stream) => {
      await new Promise<void>((done) => {
        const keep = setInterval(() => {
          s.seen();
          void stream.write(": keep-alive\n\n");
        }, 25_000);
        const off = s.bus.on((type, data) => {
          const event = type === "stopped" ? "stream.closed" : type;
          const sent = stream.writeSSE({ event, data: JSON.stringify(data) });
          if (type === "stopped") void sent.then(finish, finish);
        });
        const finish = () => {
          clearInterval(keep);
          off();
          done();
        };
        stream.onAbort(finish);
      });
    });
  });

  // ── notes, in the shape of comments ──
  const text = (b: Record<string, unknown>) => {
    const v = field.string(b, "body", { max: MAX_COMMENT_BODY });
    if (v.trim() === "")
      throw new AwikiError("invalid_argument", "`body` is empty.", {
        details: { field: "body", reason: "invalid" },
      });
    return v;
  };
  app.get(`${P}/pages/:page_id/comments`, (c) => {
    page(c);
    return c.json({ items: s.notes.threads(), next_cursor: null });
  });
  app.post(`${P}/pages/:page_id/comments`, async (c) => {
    page(c);
    const b = await jsonBody(c);
    const parentId = field.string(b, "parent_id", { max: 64, optional: true });
    const anchor = b.anchor === undefined ? undefined : parseAnchor(b.anchor);
    if (anchor === null || Buffer.byteLength(JSON.stringify(b.anchor ?? null)) > MAX_ANCHOR_BYTES) {
      throw new AwikiError("invalid_argument", "`anchor` is not a valid anchor.", {
        details: { field: "anchor", reason: "invalid" },
      });
    }
    const note = await s.notes.add(c.get("by"), text(b), {
      ...(anchor ? { anchor } : {}),
      ...(parentId ? { parentId } : {}),
    });
    s.bus.emit("comment.created");
    return c.json(note, 201);
  });
  app.patch(`${P}/comments/:id`, async (c) => {
    const note = await s.notes.edit(c.req.param("id"), c.get("by"), text(await jsonBody(c)));
    s.bus.emit("comment.edited");
    return c.json(note);
  });
  app.delete(`${P}/comments/:id`, async (c) => {
    await s.notes.remove(c.req.param("id"));
    s.bus.emit("comment.deleted");
    return c.body(null, 204);
  });
  app.post(`${P}/comments/:id/resolve`, async (c) => {
    const note = field.string(await jsonBody(c, { optional: true }), "note", {
      max: 500,
      optional: true,
    });
    const root = await s.notes.setResolved(c.req.param("id"), c.get("by"), true, note ?? null);
    s.bus.emit("thread.resolved");
    return c.json(root);
  });
  app.post(`${P}/comments/:id/reopen`, async (c) => {
    const root = await s.notes.setResolved(c.req.param("id"), c.get("by"), false, null);
    s.bus.emit("thread.reopened");
    return c.json(root);
  });

  // ── the agent's side ──
  const status = () => ({
    file: s.file,
    page: s.notes.pageId,
    draft: s.notes.number,
    owner: s.owner,
    started_at: s.startedAt,
    notes: s.notes.counts(),
  });
  app.get(`${P}/review/status`, (c) => c.json(status()));
  app.post(`${P}/review/stop`, (c) => {
    // After the answer is out.
    setTimeout(s.stop, 20);
    return c.json(status());
  });
  app.post(`${P}/review/wait`, async (c) => {
    const b = await jsonBody(c, { optional: true });
    // Agents that don't say who they are count as one session.
    const session = field.string(b, "session", { max: 200, optional: true }) ?? "unnamed";
    const wait = typeof b.timeout === "number" ? b.timeout : MAX_WAIT_S;
    if (!(wait >= 0 && wait <= MAX_WAIT_S)) {
      throw new AwikiError("invalid_argument", `\`timeout\` must be 0–${MAX_WAIT_S} seconds.`, {
        details: { field: "timeout", reason: "invalid" },
      });
    }
    const taken = () =>
      new AwikiError("conflict", "Another agent session is handling this review.", {
        hint: "Take it over only if that session is gone or your user asked you to.",
        next: ["awiki review wait --takeover"],
        details: { reason: "owned", owner_session: s.owner },
      });
    if (s.owner !== null && s.owner !== session && b.takeover !== true) throw taken();
    if (s.owner !== session) {
      s.owner = session;
      s.bus.emit("owner");
    }
    const deadline = Date.now() + wait * 1000;
    for (;;) {
      if (s.stopping) throw new AwikiError("gone", "The review was stopped.");
      if (s.owner !== session) throw taken();
      const threads = c.req.raw.signal.aborted ? [] : await s.notes.deliver();
      if (threads.length) return c.json({ ...status(), threads });
      const left = deadline - Date.now();
      if (left <= 0 || c.req.raw.signal.aborted) return c.body(null, 204);
      await new Promise<void>((wake) => {
        const done = () => {
          clearTimeout(timer);
          off();
          c.req.raw.signal.removeEventListener("abort", done);
          wake();
        };
        const timer = setTimeout(done, left);
        const off = s.bus.on(done);
        c.req.raw.signal.addEventListener("abort", done);
      });
    }
  });

  app.notFound((c) => c.json(new AwikiError("not_found", "No such route.").toBody(null), 404));
  app.onError((err, c) =>
    c.json(
      toErrorBody(err, null),
      (err instanceof AwikiError ? err.status : 500) as ContentfulStatusCode,
    ),
  );
  return app;
}

/** The draft itself, on its own port, with the content origin's headers (§16.2). */
export function createReviewContent(
  s: ReviewState,
  bridge: () => Promise<Uint8Array | null>,
): Hono {
  const app = new Hono();
  const host = new URL(s.contentUrl).host;
  app.use(async (c, next) => {
    if (c.req.header("host") !== host) return c.text("Wrong host", 421);
    await next();
    c.header("Content-Security-Policy", contentCsp(s.appUrl));
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "no-referrer");
    c.header("Cache-Control", "no-store");
  });
  app.get("/bridge.js", async (c) => {
    const bytes = await bridge();
    if (!bytes) return c.text("Not found", 404);
    c.header("Content-Type", "text/javascript; charset=utf-8");
    return c.body(new Uint8Array(bytes));
  });
  app.get("/c/:key/:number/index.html", async (c) => {
    if (!same(c.req.param("key"), s.contentKey)) return c.text("Not found", 404);
    const { kind, body, title } = s.draft;
    const html = kind === "md" ? markdownDocument(body, title) : await diagrams.render(body);
    return c.html(injectBridge(html, s.appUrl));
  });
  return app;
}
