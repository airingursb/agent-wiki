/**
 * `GET /metrics` (§18.6): Prometheus text, for an admin (session, or token
 * with the `admin` scope) or a client on a private network. Holds counts
 * only, never page titles or ids (hard rule 9).
 *
 * So far: job queue depth. Request counts, SSE connections and blob store
 * errors join it here as they are measured.
 */
import { BlockList, isIP } from "node:net";
import { AwikiError, isModerator } from "@awiki/core";
import type { Context, Hono } from "hono";
import { strictClientIp } from "../http/client-ip.js";
import type { AppDeps, AppEnv } from "../http/env.js";
import { jobCounts } from "../jobs/queue.js";
import { readCtx } from "../store/tx.js";

const PRIVATE = new BlockList();
PRIVATE.addSubnet("127.0.0.0", 8, "ipv4");
PRIVATE.addSubnet("10.0.0.0", 8, "ipv4");
PRIVATE.addSubnet("172.16.0.0", 12, "ipv4");
PRIVATE.addSubnet("192.168.0.0", 16, "ipv4");
PRIVATE.addSubnet("169.254.0.0", 16, "ipv4");
PRIVATE.addAddress("::1", "ipv6");
PRIVATE.addSubnet("fc00::", 7, "ipv6");
PRIVATE.addSubnet("fe80::", 10, "ipv6");

/** Loopback, RFC 1918, link-local or unique-local. Anything unparsable is not private. */
export function isPrivateAddress(address: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  const ip = mapped?.[1] ?? address;
  const family = isIP(ip);
  if (family === 4) return PRIVATE.check(ip, "ipv4");
  if (family === 6) return PRIVATE.check(ip, "ipv6");
  return false;
}

/**
 * Whether the client is on a private network, as far as can be told for
 * sure (`strictClientIp`): behind a proxy that `trust_proxy` does not
 * declare, every request would otherwise come from a private address. The
 * reverse proxy should block `/metrics` from the internet anyway (§18.6).
 */
export function fromPrivateNetwork(c: Context, trustProxy: number): boolean {
  const ip = strictClientIp(c, trustProxy, isPrivateAddress);
  return ip !== null && isPrivateAddress(ip);
}

/** Escapes a Prometheus label value. */
function label(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

export function metricsRoutes(app: Hono<AppEnv>, deps: AppDeps): void {
  app.get("/metrics", async (c) => {
    const auth = c.get("auth");
    const actor = auth.actor;
    if (!isModerator(actor) && !fromPrivateNetwork(c, deps.config.trustProxy ?? 0)) {
      const hint =
        "Scrape from a private address, or send an admin's token with the admin scope (`awiki token create --scopes admin`).";
      if (actor.kind === "anonymous")
        throw new AwikiError("unauthenticated", "Metrics are for admins and the private network.", {
          hint,
          details: { reason: "missing" },
        });
      throw new AwikiError("forbidden", "Metrics are for admins and the private network.", {
        hint,
        details: actor.role === "admin" ? { need: "admin", reason: "scope" } : { need: "admin" },
      });
    }
    const counts = await jobCounts(readCtx(deps.db, deps.clock));
    const lines = [
      "# HELP awiki_jobs Jobs waiting (queued), running, or given up on (failed), by type.",
      "# TYPE awiki_jobs gauge",
      ...counts.map((r) => `awiki_jobs{type="${label(r.type)}",state="${r.state}"} ${r.count}`),
    ];
    return c.body(`${lines.join("\n")}\n`, 200, {
      "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
      "Cache-Control": "no-store",
    });
  });
}
