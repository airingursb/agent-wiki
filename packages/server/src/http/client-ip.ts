import type { IncomingMessage } from "node:http";
import type { Context } from "hono";

/**
 * The client address for rate limits. With `trustProxy = 0` (the default)
 * it is the socket's peer and `X-Forwarded-For` is ignored: a client can
 * write anything there. Behind N trusted proxies, each appends the address
 * it saw, so the client is the Nth entry from the right; entries to its left
 * are client-supplied and never used.
 */
export function clientIp(c: Context, trustProxy = 0): string {
  const socket = (c.env as { incoming?: IncomingMessage } | undefined)?.incoming?.socket
    ?.remoteAddress;
  if (trustProxy > 0) {
    const hops = (c.req.header("X-Forwarded-For") ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const ip = hops.length >= trustProxy ? hops[hops.length - trustProxy] : hops[0];
    if (ip) return ip;
  }
  return socket ?? "local";
}
