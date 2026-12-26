/** Entry point for `awiki review` (§11.7), imported lazily by the CLI like `awiki server`. */
import { createHash, randomBytes } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { basename } from "node:path";
import { AwikiError, isSlideDeck, renderPage } from "@awiki/core";
import { type ServerType, serve } from "@hono/node-server";
import { readBridge } from "../content/app.js";
import { ShellAssets } from "../http/shell-assets.js";
import { Bus, createReviewApp, createReviewContent, type Draft, type ReviewState } from "./app.js";
import { Notes } from "./notes.js";

const HOST = "127.0.0.1";
const POLL_MS = 300;
/** A review nobody has open and no agent waits on stops by itself. */
const IDLE_MS = 8 * 60 * 60 * 1000;
const MAX_BYTES = 10 * 1024 * 1024;

export interface ReviewOptions {
  /** Absolute path of the draft. */
  file: string;
  /** App port; 0 picks a free one. */
  port?: number;
  pollMs?: number;
  idleMs?: number;
  shellDir?: string;
  bridgePath?: string;
}

export interface RunningReview {
  url: string;
  /** Bearer token for the CLI; in the URL's `?key=` it signs the browser in. */
  key: string;
  /** Resolves when it stops: `review stop`, `close()` or nobody using it. */
  stopped: Promise<void>;
  close(): Promise<void>;
}

async function load(file: string): Promise<Draft & { sha256: string }> {
  const [bytes, info] = await Promise.all([readFile(file), stat(file)]);
  if (bytes.length > MAX_BYTES) {
    throw new AwikiError("payload_too_large", `${file} is larger than 10 MB.`);
  }
  const body = new TextDecoder().decode(bytes);
  const kind = /\.(md|markdown)$/i.test(file) ? "md" : isSlideDeck(body) ? "slides" : "html";
  const name = basename(file);
  return {
    name,
    kind,
    body,
    title: (renderPage(kind, body).title ?? name).slice(0, 300) || name,
    changedAt: Math.round(info.mtimeMs),
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

type Handler = (req: Request, env?: unknown) => Response | Promise<Response>;
/** Listens first, so the handler can be built knowing its own port. */
function listen(handler: () => Handler, port: number): Promise<ServerType> {
  return new Promise((ok, fail) => {
    const server = serve({ fetch: (req, env) => handler()(req, env), port, hostname: HOST }, () =>
      ok(server),
    );
    server.once("error", fail);
  });
}
const urlOf = (s: ServerType) => `http://${HOST}:${(s.address() as AddressInfo).port}`;

export async function startReview(o: ReviewOptions): Promise<RunningReview> {
  const notes = await Notes.open(o.file, Date.now);
  const { sha256, ...draft } = await load(o.file);
  await notes.draft(sha256);

  let appHandler: Handler = () => new Response("Starting", { status: 503 });
  let contentHandler: Handler = appHandler;
  const app = await listen(() => appHandler, o.port ?? 0);
  const content = await listen(() => contentHandler, 0).catch((err) => {
    app.close();
    throw err;
  });

  let lastSeen = Date.now();
  let onStopped = () => {};
  const stopped = new Promise<void>((r) => {
    onStopped = r;
  });
  let closing: Promise<void> | undefined;
  const close = () => {
    closing ??= (async () => {
      clearInterval(timer);
      state.stopping = true;
      state.bus.emit("stopped", { reason: "stopped" });
      // Let the last event out, then drop what is left (open streams).
      await new Promise((r) => setTimeout(r, 50));
      await Promise.all(
        [app, content].map(
          (s) =>
            new Promise<void>((r) => {
              s.close(() => r());
              if ("closeAllConnections" in s) s.closeAllConnections();
            }),
        ),
      );
      onStopped();
    })();
    return closing;
  };

  const state: ReviewState = {
    file: o.file,
    startedAt: Date.now(),
    key: randomBytes(32).toString("base64url"),
    contentKey: randomBytes(16).toString("base64url"),
    appUrl: urlOf(app),
    contentUrl: urlOf(content),
    notes,
    draft,
    owner: null,
    stopping: false,
    bus: new Bus(),
    assets: new ShellAssets(o.shellDir),
    seen: () => {
      lastSeen = Date.now();
    },
    stop: () => void close(),
  };
  appHandler = createReviewApp(state).fetch;
  contentHandler = createReviewContent(state, () => readBridge(o.bridgePath)).fetch;

  // Polling, not fs.watch: editors replace files, and watchers lose those.
  let known = { at: -1, size: -1 };
  let busy = false;
  const poll = async () => {
    if (busy) return;
    busy = true;
    try {
      const now = await stat(o.file);
      if (now.mtimeMs === known.at && now.size === known.size) return;
      const next = await load(o.file);
      known = { at: now.mtimeMs, size: now.size };
      // Half-way through a save the file can be empty; the next poll sees the rest.
      if (next.body === "" || !(await notes.draft(next.sha256))) return;
      const { sha256: _, ...changed } = next;
      state.draft = changed;
      state.bus.emit("page.published", {
        data: { version: { id: `draft-${notes.number}`, number: notes.number } },
      });
    } catch {
      // Gone or unreadable for a moment: keep showing the last draft.
    } finally {
      busy = false;
      if (Date.now() - lastSeen > (o.idleMs ?? IDLE_MS)) void close();
    }
  };
  const timer = setInterval(() => void poll(), o.pollMs ?? POLL_MS);

  return { url: state.appUrl, key: state.key, stopped, close };
}

export { notesPath, readOpenNotes } from "./notes.js";
