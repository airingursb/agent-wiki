/**
 * What the HTTP app needs to know about its deployment. The full loader
 * (flags > env > file > defaults, §18.2) arrives with `awiki server` (#30).
 */
export interface ServerConfig {
  /** App origin URL, e.g. `http://localhost:7420` (§4.2). */
  publicUrl: string;
  /** Content origin URL, e.g. `http://127.0.0.1:7421`. */
  contentUrl: string;
}

export function appOrigin(config: ServerConfig): string {
  return new URL(config.publicUrl).origin;
}

/** Cookies get `Secure` whenever the app origin is https (§12.7). */
export function secureCookies(config: ServerConfig): boolean {
  return new URL(config.publicUrl).protocol === "https:";
}
