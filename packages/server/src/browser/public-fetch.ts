/**
 * A fetch for addresses that pages name (D47): `https:` only, and only to
 * public IP addresses. The check is on the address the socket connects to, so
 * a name that resolves to a private address, now or on a second lookup, gets
 * nowhere. Used for what pages load while the server renders them.
 */
import { lookup } from "node:dns";
import type { IncomingMessage } from "node:http";
import { request } from "node:https";
import { BlockList, isIP } from "node:net";

const blocked = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10], // carrier-grade NAT, also used inside clouds
  ["127.0.0.0", 8],
  ["169.254.0.0", 16], // link-local: cloud metadata
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3], // multicast, reserved, broadcast
] as const)
  blocked.addSubnet(net, bits, "ipv4");
/** Everything but global unicast (2000::/3), less the ranges in it that carry an IPv4 address. */
const global6 = new BlockList();
global6.addSubnet("2000::", 3, "ipv6");
for (const [net, bits] of [
  ["2001::", 23], // protocol assignments, Teredo
  ["2001:db8::", 32],
  ["2002::", 16], // 6to4
] as const)
  blocked.addSubnet(net, bits, "ipv6");

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blocked.check(address, "ipv4");
  if (family === 6) return global6.check(address, "ipv6") && !blocked.check(address, "ipv6");
  return false;
}

export interface Fetched {
  status: number;
  headers: [string, string][];
  body: Uint8Array;
}

export interface PublicFetchOptions {
  headers?: Record<string, string>;
  signal?: AbortSignal;
  maxBytes?: number;
}

const MAX_BYTES = 20 * 1024 * 1024;
const TIMEOUT_MS = 10_000;

/** One GET, without following redirects: the browser asks again, and that is checked again. */
export function publicFetch(url: string, o: PublicFetchOptions = {}): Promise<Fetched> {
  const u = new URL(url);
  const host = u.hostname.replace(/^\[|\]$/g, "");
  return new Promise((resolve, reject) => {
    const refuse = () => new Error(`${u.host} is not a public address`);
    if (u.protocol !== "https:" || u.username || u.password) return reject(refuse());
    // A literal address is connected to without a lookup.
    if (isIP(host) && !isPublicAddress(host)) return reject(refuse());
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    const req = request(
      u,
      {
        method: "GET",
        headers: { ...o.headers, "accept-encoding": "identity" },
        signal: o.signal ? AbortSignal.any([signal, o.signal]) : signal,
        // Answers only with addresses that pass, so those are all it can connect to.
        lookup: (name, options, done) => {
          lookup(name, { ...options, all: true }, (err, found) => {
            const ok = err ? [] : found.filter((a) => isPublicAddress(a.address));
            const first = ok[0];
            if (!first) return done(err ?? (refuse() as NodeJS.ErrnoException), "", 0);
            if (options.all) (done as unknown as (e: null, a: typeof ok) => void)(null, ok);
            else done(null, first.address, first.family);
          });
        },
      },
      (res: IncomingMessage) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (c: Buffer) => {
          size += c.length;
          if (size > (o.maxBytes ?? MAX_BYTES)) req.destroy(new Error("the file is too large"));
          else chunks.push(c);
        });
        res.on("error", reject);
        res.on("end", () => {
          const headers: [string, string][] = [];
          for (let i = 0; i < res.rawHeaders.length; i += 2)
            headers.push([res.rawHeaders[i] as string, res.rawHeaders[i + 1] as string]);
          resolve({ status: res.statusCode ?? 502, headers, body: Buffer.concat(chunks) });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}
