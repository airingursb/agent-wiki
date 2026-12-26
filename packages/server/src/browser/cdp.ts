/**
 * The DevTools protocol over a pipe (`--remote-debugging-pipe`): NUL-separated
 * JSON on file descriptors 3 and 4. No port is opened, so nothing else on the
 * machine can drive the browser.
 */
import type { Readable, Writable } from "node:stream";

export type Params = Record<string, unknown>;
// biome-ignore lint/suspicious/noExplicitAny: protocol results are read field by field
export type CdpResult = any;

interface Message {
  id?: number;
  sessionId?: string;
  method?: string;
  params?: CdpResult;
  result?: CdpResult;
  error?: { message: string };
}

type Listener = (params: CdpResult) => void;

export class Cdp {
  private next = 1;
  private readonly waiting = new Map<
    number,
    { resolve: (r: CdpResult) => void; reject: (e: Error) => void }
  >();
  /** `<sessionId> <method>` → listeners. */
  private readonly listeners = new Map<string, Set<Listener>>();
  private dead: Error | null = null;

  constructor(
    private readonly to: Writable,
    from: Readable,
  ) {
    let parts: Buffer[] = [];
    from.on("data", (chunk: Buffer) => {
      let start = 0;
      for (let end = chunk.indexOf(0); end !== -1; end = chunk.indexOf(0, start)) {
        parts.push(chunk.subarray(start, end));
        const text = Buffer.concat(parts).toString("utf8");
        parts = [];
        start = end + 1;
        this.receive(JSON.parse(text) as Message);
      }
      if (start < chunk.length) parts.push(chunk.subarray(start));
    });
    const gone = () => this.close(new Error("the browser went away"));
    from.on("close", gone);
    from.on("error", gone);
    to.on("error", gone);
  }

  send(method: string, params: Params = {}, sessionId?: string): Promise<CdpResult> {
    if (this.dead) return Promise.reject(this.dead);
    const id = this.next++;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.to.write(
        `${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`,
      );
    });
  }

  on(method: string, sessionId: string, fn: Listener): void {
    const key = `${sessionId} ${method}`;
    const set = this.listeners.get(key) ?? new Set();
    set.add(fn);
    this.listeners.set(key, set);
  }

  /** Forgets a session's listeners once its page is closed. */
  forget(sessionId: string): void {
    for (const key of this.listeners.keys())
      if (key.startsWith(`${sessionId} `)) this.listeners.delete(key);
  }

  /** Throws once the browser is gone. */
  check(): void {
    if (this.dead) throw this.dead;
  }

  close(reason: Error): void {
    if (this.dead) return;
    this.dead = reason;
    for (const w of this.waiting.values()) w.reject(reason);
    this.waiting.clear();
    this.listeners.clear();
  }

  private receive(m: Message): void {
    if (m.id !== undefined) {
      const w = this.waiting.get(m.id);
      this.waiting.delete(m.id);
      if (m.error) w?.reject(new Error(`chromium: ${m.error.message}`));
      else w?.resolve(m.result);
      return;
    }
    if (m.method)
      for (const fn of this.listeners.get(`${m.sessionId ?? ""} ${m.method}`) ?? []) fn(m.params);
  }
}
