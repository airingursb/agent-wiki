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

/**
 * The client address for an access decision (the `/metrics` private-network
 * rule), or null when it cannot be known. Stricter than `clientIp`, which
 * only keys rate limits and can afford a guess:
 *
 * - `trustProxy = 0`: the socket peer, but only if the request carries no
 *   `X-Forwarded-For`, `Forwarded` or `X-Real-IP`. Such a header means a
 *   proxy we were not told about sits in front (so the peer is the proxy, on
 *   the private network, whoever the client is), or a client pretending.
 * - `trustProxy = N`: the Nth `X-Forwarded-For` entry from the right, and
 *   only if there are at least N entries and the socket peer (the nearest
 *   proxy) passes `trustedPeer`. No fallback to the leftmost entry or to
 *   the socket.
 */
export function strictClientIp(
  c: Context,
  trustProxy: number,
  trustedPeer: (address: string) => boolean,
): string | null {
  const socket = (c.env as { incoming?: IncomingMessage } | undefined)?.incoming?.socket
    ?.remoteAddress;
  if (!socket) return null;
  if (trustProxy <= 0) {
    for (const name of ["X-Forwarded-For", "Forwarded", "X-Real-IP"]) {
      if (c.req.header(name) !== undefined) return null;
    }
    return socket;
  }
  if (!trustedPeer(socket)) return null;
  const hops = (c.req.header("X-Forwarded-For") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (hops.length < trustProxy) return null;
  return hops[hops.length - trustProxy] ?? null;
}
