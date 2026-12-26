/**
 * What the HTTP app needs to know about its deployment. The full loader
 * (flags > env > file > defaults, §18.2) arrives with `awiki server` (#30).
 */
import { randomBytes } from "node:crypto";

export interface ServerConfig {
  /** App origin URL, e.g. `http://localhost:7420` (§4.2). */
  publicUrl: string;
  /** Content origin URL, e.g. `http://127.0.0.1:7421`. */
  contentUrl: string;
  /**
   * HMAC key (32 bytes) for content passes and unlock tokens (§8.3, §16.5).
   * `awiki server` loads it from `<data>/secrets/pass.key` or `AWIKI_PASS_KEY`
   * (#30). When absent, a random key is made once per config object, so
   * passes stop working after a restart; fine for tests and `pnpm dev`.
   */
  passKey?: Uint8Array;
  /** `https` (default) lets pages load https: resources; `none` keeps them to 'self' (D9). */
  contentExternal?: "https" | "none";
  /** Built bridge script served at `/bridge.js` on the content origin. Default: the reader package's build. */
  bridgePath?: string;
  /**
   * How many reverse proxies in front of the server append to
   * `X-Forwarded-For` (§18.2 `trust_proxy`). 0: use the socket address.
   */
  trustProxy?: number;
  /** Bytes of assets per space (D18, D44). Default 1 GiB personal, 5 GiB team; tests lower them. */
  assetQuota?: Partial<Record<"personal" | "team", number>>;
  /** Built reader shell (`dist/shell` with `.vite/manifest.json`). Default: the reader package's build. */
  shellDir?: string;
  /**
   * Event streams (§15.2, D37): how often the outbox is polled while a stream
   * waits (default 250 ms), how often a stream re-checks access (60 s), and
   * the keep-alive interval (25 s). Tests shorten them.
   */
  events?: { pollMs?: number; recheckMs?: number; keepAliveMs?: number };
}

export function appOrigin(config: ServerConfig): string {
  return new URL(config.publicUrl).origin;
}

export function contentOrigin(config: ServerConfig): string {
  return new URL(config.contentUrl).origin;
}

/** Cookies get `Secure` whenever the app origin is https (§12.7). */
export function secureCookies(config: ServerConfig): boolean {
  return new URL(config.publicUrl).protocol === "https:";
}

const generatedKeys = new WeakMap<ServerConfig, Uint8Array>();

/** The pass key; the same bytes for every app built from one config object. */
export function passKey(config: ServerConfig): Uint8Array {
  if (config.passKey) {
    if (config.passKey.length < 32) throw new Error("passKey must be at least 32 bytes");
    return config.passKey;
  }
  let key = generatedKeys.get(config);
  if (!key) {
    key = randomBytes(32);
    generatedKeys.set(config, key);
  }
  return key;
}

/**
 * Approximate registrable domain: the last two labels of a host name, or the
 * whole host for IP addresses and single-label hosts. Good enough for a
 * startup warning; it treats `a.co.uk` and `b.co.uk` as one site, which only
 * makes the warning stricter.
 */
function site(host: string): string {
  if (/^[\d.]+$/.test(host) || host.includes(":") || !host.includes(".")) return host;
  return host.split(".").slice(-2).join(".");
}

/**
 * Startup checks for the two origins (§4.2, D9). Returns warnings; `awiki
 * server` prints them (#30). The content origin must be another site than the
 * app origin in production, so a sandbox escape can't read app cookies.
 */
export function checkOrigins(config: ServerConfig): string[] {
  const app = new URL(config.publicUrl);
  const content = new URL(config.contentUrl);
  const warnings: string[] = [];
  if (app.origin === content.origin) {
    warnings.push(
      `content_url (${content.origin}) is the same origin as public_url; author pages could read the app's cookies. Use another site.`,
    );
  } else if (
    site(app.hostname) === site(content.hostname) &&
    (app.protocol === "https:" || content.protocol === "https:")
  ) {
    warnings.push(
      `content_url (${content.hostname}) is on the same site as public_url (${app.hostname}); use a different registrable domain in production (e.g. wiki.example.com and wiki-content.example.net).`,
    );
  }
  if (app.protocol === "https:" && content.protocol !== "https:") {
    warnings.push(
      "public_url is https but content_url is not; browsers will block the content frame as mixed content.",
    );
  }
  return warnings;
}
