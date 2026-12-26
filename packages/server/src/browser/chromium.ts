/**
 * The headless browser behind PDFs, covers and the text of apps (§14.7, D47).
 * Started when a job needs it, stopped after a while without work. It has no
 * network of its own: `fetchFor` answers every request a page makes.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { access, constants, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { Cdp, type CdpResult, type Params } from "./cdp.js";
import type { Fetched } from "./public-fetch.js";

export interface PageRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
}
/** Answers a request of a page, or null to refuse it. */
export type PageFetch = (req: PageRequest, signal: AbortSignal) => Promise<Fetched | null>;

export interface ChromiumOptions {
  path: string;
  /** Chromium's own sandbox. Default on. */
  sandbox?: boolean;
  /** Stops after this long without a page. Default 1 min. */
  idleMs?: number;
}

const NAMES = ["chromium", "chromium-browser", "google-chrome-stable", "google-chrome", "chrome"];
const PLACES = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
];

const runnable = (path: string) =>
  access(path, constants.X_OK).then(
    () => true,
    () => false,
  );

/** `off` → null; a path → that; unset → the first usual name that is installed. */
export async function findChromium(
  setting: string | null,
  env: Record<string, string | undefined>,
): Promise<string | null> {
  if (setting === "off") return null;
  if (setting !== null) {
    if (!isAbsolute(setting) || !(await runnable(setting)))
      throw new Error(`chromium = ${setting}: no program there (give a full path, or \`off\`).`);
    return setting;
  }
  const dirs = (env.PATH ?? "").split(delimiter).filter(isAbsolute);
  for (const path of [...dirs.flatMap((d) => NAMES.map((n) => join(d, n))), ...PLACES])
    if (await runnable(path)) return path;
  return null;
}

const FLAGS = [
  "--headless",
  "--remote-debugging-pipe",
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-background-networking",
  "--disable-component-update",
  "--disable-default-apps",
  "--disable-dev-shm-usage",
  "--disable-domain-reliability",
  "--disable-extensions",
  "--disable-gpu",
  "--disable-sync",
  "--hide-scrollbars",
  "--metrics-recording-only",
  "--no-proxy-server",
  "--mute-audio",
  "--password-store=basic",
  "--use-mock-keychain",
  // No network: names and addresses resolve to nothing, and WebRTC sends no packets.
  "--host-resolver-rules=MAP * ~NOTFOUND",
  "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
];

interface Running {
  child: ChildProcess;
  cdp: Cdp;
  profile: string;
}

const START_MS = 20_000;
/** Quiet for this long means loaded; a page that never is counts as loaded after `SETTLE_MS`. */
const QUIET_MS = 500;
const SETTLE_MS = 10_000;

/** What a job does with a loaded page. */
export interface LoadedPage {
  /** A DevTools command on this page. */
  send(method: string, params?: Params): Promise<CdpResult>;
  /** The value of an expression, run outside the page's own scripts. */
  evaluate(expression: string): Promise<unknown>;
}

export interface OpenOptions {
  url: string;
  fetch: PageFetch;
  signal: AbortSignal;
  width?: number;
  height?: number;
  /** `print` applies the page's print styles while it loads. */
  media?: "screen" | "print";
}

export class Chromium {
  private running: Promise<Running> | null = null;
  private pages = 0;
  private idle: ReturnType<typeof setTimeout> | undefined;
  private closed = false;

  constructor(private readonly o: ChromiumOptions) {}

  /** Opens `url` in a context of its own, waits until it settles and runs `use` on it. */
  async withPage<T>(o: OpenOptions, use: (page: LoadedPage) => Promise<T>): Promise<T> {
    if (this.closed) throw new Error("the browser is closed");
    o.signal.throwIfAborted();
    clearTimeout(this.idle);
    this.pages++;
    try {
      const { cdp } = await this.start();
      const { browserContextId } = await cdp.send("Target.createBrowserContext");
      const stop = new AbortController();
      const drop = () => {
        stop.abort();
        // Ends whatever `use` waits for: its commands fail once the page is gone.
        void cdp.send("Target.disposeBrowserContext", { browserContextId }).catch(() => {});
      };
      o.signal.addEventListener("abort", drop, { once: true });
      try {
        // Aborted while the browser was starting: nothing told `drop`.
        o.signal.throwIfAborted();
        const page = await this.open(cdp, browserContextId, o, stop.signal);
        return await use(page);
      } catch (err) {
        // An aborted job says why it was aborted, not what broke because of it.
        o.signal.throwIfAborted();
        throw err;
      } finally {
        o.signal.removeEventListener("abort", drop);
        drop();
      }
    } finally {
      this.pages--;
      if (this.pages === 0 && !this.closed) {
        this.idle = setTimeout(() => void this.stop(), this.o.idleMs ?? 60_000);
        this.idle.unref();
      }
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.idle);
    await this.stop();
  }

  private async open(
    cdp: Cdp,
    browserContextId: string,
    o: OpenOptions,
    signal: AbortSignal,
  ): Promise<LoadedPage> {
    const { targetId } = await cdp.send("Target.createTarget", {
      url: "about:blank",
      browserContextId,
      width: o.width ?? 1200,
      height: o.height ?? 900,
    });
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    signal.throwIfAborted();
    signal.addEventListener("abort", () => cdp.forget(sessionId), { once: true });
    const send = (method: string, params?: Params) => cdp.send(method, params, sessionId);

    let inFlight = 0;
    let quietSince = Date.now();
    cdp.on("Fetch.requestPaused", sessionId, (p) => {
      inFlight++;
      void this.answer(send, p, o.fetch, signal).finally(() => {
        inFlight--;
        quietSince = Date.now();
      });
    });
    // A dialog would block the page forever.
    cdp.on("Page.javascriptDialogOpening", sessionId, () => {
      void send("Page.handleJavaScriptDialog", { accept: false }).catch(() => {});
    });
    let loaded = false;
    cdp.on("Page.loadEventFired", sessionId, () => {
      loaded = true;
      quietSince = Date.now();
    });
    await send("Page.enable");
    await send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
    await send("Browser.setDownloadBehavior", { behavior: "deny", browserContextId });
    await send("Emulation.setDeviceMetricsOverride", {
      width: o.width ?? 1200,
      height: o.height ?? 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await send("Emulation.setEmulatedMedia", {
      media: o.media === "print" ? "print" : "screen",
      features: [
        { name: "prefers-color-scheme", value: "light" },
        // Pages that move things in on scroll or load show their end state.
        { name: "prefers-reduced-motion", value: "reduce" },
      ],
    });
    const nav = await send("Page.navigate", { url: o.url });
    if (nav.errorText) throw new Error(`the page did not load: ${nav.errorText}`);

    const deadline = Date.now() + SETTLE_MS;
    while (Date.now() < deadline) {
      if (loaded && inFlight === 0 && Date.now() - quietSince >= QUIET_MS) break;
      signal.throwIfAborted();
      cdp.check();
      await new Promise((r) => setTimeout(r, 50));
    }
    const { frameTree } = await send("Page.getFrameTree");
    const world = await send("Page.createIsolatedWorld", {
      frameId: frameTree.frame.id,
      worldName: "awiki",
    });
    const evaluate = async (expression: string) => {
      const r = await send("Runtime.evaluate", {
        expression,
        contextId: world.executionContextId,
        returnByValue: true,
        awaitPromise: true,
        timeout: 5000,
      });
      if (r.exceptionDetails) throw new Error("a script on the page failed");
      return r.result.value as unknown;
    };
    await evaluate(
      "Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 3000))]).then(() => 1)",
    );
    return { send, evaluate };
  }

  private async answer(
    send: LoadedPage["send"],
    p: CdpResult,
    fetch: PageFetch,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      const { url, method, headers } = p.request;
      const res = await fetch({ url, method, headers }, signal).catch(() => null);
      if (signal.aborted) return;
      if (!res) {
        await send("Fetch.failRequest", { requestId: p.requestId, errorReason: "BlockedByClient" });
        return;
      }
      await send("Fetch.fulfillRequest", {
        requestId: p.requestId,
        responseCode: res.status,
        responseHeaders: res.headers.map(([name, value]) => ({ name, value })),
        body: Buffer.from(res.body).toString("base64"),
      });
    } catch {
      // The page went away, or moved on.
    }
  }

  private start(): Promise<Running> {
    this.running ??= this.launch().catch((err) => {
      this.running = null;
      throw err;
    });
    const running = this.running;
    return running.then((r) => {
      try {
        r.cdp.check();
        return r;
      } catch {
        // Its pipe broke but the process hasn't ended: start over with another.
        if (this.running === running) this.running = null;
        r.child.kill("SIGKILL");
        return this.start();
      }
    });
  }

  private async launch(): Promise<Running> {
    const profile = await mkdtemp(join(tmpdir(), "awiki-chromium-"));
    const child = spawn(
      this.o.path,
      [
        ...FLAGS,
        ...(this.o.sandbox === false ? ["--no-sandbox"] : []),
        `--user-data-dir=${profile}`,
        "about:blank",
      ],
      {
        stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"],
        // Nothing of the server's environment: it may hold credentials.
        env: { PATH: process.env.PATH, HOME: profile, TMPDIR: profile, LANG: "en_US.UTF-8" },
      },
    );
    let said = "";
    child.stderr?.on("data", (c: Buffer) => {
      said = (said + c.toString("utf8")).slice(-4000);
    });
    const cdp = new Cdp(child.stdio[3] as Writable, child.stdio[4] as Readable);
    const exited = new Promise<never>((_, reject) => {
      const gone = (why: string) => {
        cdp.close(new Error("the browser stopped"));
        void rm(profile, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
        reject(new Error(why));
      };
      child.once("error", (err) => gone(`chromium did not start: ${err.message}`));
      child.once("exit", (code, sig) => {
        const sandbox = /sandbox/i.test(said)
          ? " (its sandbox is not available here: see chromium_sandbox)"
          : "";
        gone(`chromium stopped (${sig ?? code})${sandbox}`);
      });
    });
    exited.catch(() => {});
    let timer: ReturnType<typeof setTimeout> | undefined;
    const slow = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("chromium did not start in time")), START_MS);
    });
    try {
      await Promise.race([cdp.send("Browser.getVersion"), exited, slow]);
    } catch (err) {
      child.kill("SIGKILL");
      // The reason it stopped, rather than the broken pipe that followed.
      throw await Promise.race([exited.catch((e: Error) => e), slow.catch(() => err)]);
    } finally {
      clearTimeout(timer);
    }
    return { child, cdp, profile };
  }

  private async stop(): Promise<void> {
    const running = await this.running?.catch(() => null);
    this.running = null;
    if (!running) return;
    const { child, cdp } = running;
    if (child.exitCode !== null || child.signalCode !== null) return;
    const gone = new Promise((r) => child.once("exit", r));
    void cdp.send("Browser.close").catch(() => {});
    const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
    await gone;
    clearTimeout(timer);
  }
}
