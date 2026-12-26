/**
 * Draws Mermaid with Pele in one worker thread (§14.2, D43). Diagram source is
 * untrusted and drawing is synchronous, so it must not run on the server's
 * event loop: the worker is stopped when a diagram takes too long, and the
 * next one gets a new worker.
 *
 * The worker's code is a string because it has to run the same from `src/`
 * (tests), `dist/` and the packed CLI; all it needs is Pele's address.
 */
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";

const require = createRequire(import.meta.url);
export const PELE_VERSION: string = require("pele/package.json").version;

/** Why a diagram has no drawing. `line` is 1-based within its source. */
export type DrawFailure =
  | { ok: false; reason: "syntax"; line: number | null }
  | { ok: false; reason: "unsupported" | "limit" | "timeout" };
export type Drawing = { ok: true; svg: string; width: number } | DrawFailure;

export const DRAW_TIMEOUT_MS = 3_000;
/** Pele's own limits: characters of source, edges, and characters of SVG. */
const LIMITS = { limit: 50_000, maxEdges: 5_000, outputLimit: 1024 * 1024 };

const CODE = `
const { parentPort, workerData } = require("node:worker_threads");
import(workerData.pele).then(({ render }) => {
  parentPort.on("message", ({ source, idPrefix }) => {
    try {
      const { svg, width } = render(source, { ...workerData.limits, idPrefix });
      parentPort.postMessage({ ok: true, svg, width });
    } catch (e) {
      parentPort.postMessage({ ok: false, code: e && e.code, line: e && e.line });
    }
  });
  parentPort.postMessage("ready");
});
`;

type Reply = Drawing | { ok: false; code?: unknown; line?: unknown };

function toDrawing(r: Reply): Drawing {
  if (r.ok || "reason" in r) return r;
  if (r.code === "unsupported-diagram") return { ok: false, reason: "unsupported" };
  if (r.code === "limit") return { ok: false, reason: "limit" };
  const line = typeof r.line === "number" && r.line > 0 ? r.line : null;
  return { ok: false, reason: "syntax", line };
}

export interface DiagramWorkerOptions {
  timeoutMs?: number;
  /** Module with a `render` like Pele's; tests pass one that hangs. */
  module?: string;
}

export class DiagramWorker {
  private worker: Promise<Worker> | null = null;
  /** Drawings run one at a time, in the order they were asked for. */
  private last: Promise<unknown> = Promise.resolve();

  constructor(private readonly o: DiagramWorkerOptions = {}) {}

  draw(source: string, idPrefix: string): Promise<Drawing> {
    const next = this.last.then(() => this.run(source, idPrefix));
    this.last = next.catch(() => {});
    return next;
  }

  private start(): Promise<Worker> {
    const pele = this.o.module ?? pathToFileURL(require.resolve("pele")).href;
    const w = new Worker(CODE, {
      eval: true,
      workerData: { pele, limits: LIMITS },
      resourceLimits: { maxOldGenerationSizeMb: 256 },
    });
    return new Promise<Worker>((ok, fail) => {
      const gone = (err?: unknown) => {
        this.worker = null;
        fail(err instanceof Error ? err : new Error("the diagram worker stopped"));
      };
      w.once("error", gone);
      w.once("exit", gone);
      w.once("message", () => {
        // An idle worker must not keep the process alive.
        w.unref();
        ok(w);
      });
    });
  }

  private async run(source: string, idPrefix: string): Promise<Drawing> {
    this.worker ??= this.start();
    // A worker that can't start at all is an installation problem: let the caller log it.
    const w = await this.worker;
    return new Promise<Drawing>((done) => {
      const finish = (d: Drawing) => {
        clearTimeout(timer);
        w.off("message", onMessage);
        w.off("error", onStop);
        w.off("exit", onStop);
        w.unref();
        done(d);
      };
      const onMessage = (r: Reply) => finish(toDrawing(r));
      // Out of memory, or a crash: this diagram's fault, as far as we can tell.
      const onStop = () => {
        this.worker = null;
        finish({ ok: false, reason: "limit" });
      };
      const timer = setTimeout(() => {
        this.worker = null;
        finish({ ok: false, reason: "timeout" });
        void w.terminate();
      }, this.o.timeoutMs ?? DRAW_TIMEOUT_MS);
      w.on("message", onMessage);
      w.on("error", onStop);
      w.on("exit", onStop);
      w.ref();
      w.postMessage({ source, idPrefix });
    });
  }

  async close(): Promise<void> {
    const w = await this.worker?.catch(() => null);
    this.worker = null;
    await w?.terminate();
  }
}
