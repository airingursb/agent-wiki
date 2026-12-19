import { AwikiError, parseSelector, type VersionRef } from "@awiki/core";
import type { Page } from "./api-types.js";
import { type Binding, bindingKey, getBinding } from "./bindings.js";
import type { ApiClient } from "./client.js";
import { type Ctx, clientFor, serverFor } from "./context.js";
import { storedUnlock, unlock } from "./unlocks.js";

/** A page named on the command line, resolved to a server and id (hard rule 3). */
export interface PageTarget {
  server: string;
  client: ApiClient;
  page: string;
  /** From `@n` / `@v_…` in the selector. */
  version: VersionRef | null;
  /** Set when the selector was a local file: its binding key and binding. */
  file: { key: string; binding: Binding } | null;
}

/**
 * Resolves `pg_…`, `awiki://space/slug`, `/p/…` URLs (each with an optional
 * `@version`) and previously published local files, all through
 * `core/selector.ts`. Addresses go through `GET /resolve`, so aliases work.
 */
export async function resolvePage(
  ctx: Ctx,
  ref: string | undefined,
  serverFlag: string | undefined,
  password?: string,
): Promise<PageTarget> {
  const target = await resolveRef(ctx, ref, serverFlag);
  // Password pages: trade --password for an unlock token, else reuse a stored one.
  const token =
    password !== undefined
      ? await unlock(ctx.paths, target.client, target.page, password, ctx.io.now())
      : await storedUnlock(ctx.paths, target.server, target.page, ctx.io.now());
  if (token) target.client.unlockTokens.push(token);
  return target;
}

async function resolveRef(
  ctx: Ctx,
  ref: string | undefined,
  serverFlag: string | undefined,
): Promise<PageTarget> {
  if (!ref) {
    throw new AwikiError(
      "invalid_argument",
      "Which page? Pass a page id, awiki:// address, /p/ URL or a published file.",
      {
        details: { field: "page", reason: "missing" },
      },
    );
  }
  const selector = parseSelector(ref);
  if (selector.kind === "file") {
    const key = await bindingKey(selector.path, ctx.io.cwd);
    const binding = await getBinding(ctx.paths, key);
    if (!binding) {
      throw new AwikiError(
        "not_found",
        `${selector.path} is not bound to a page on this machine.`,
        {
          hint: "Publish it first (`awiki publish <file>`), or pass the page id or address instead.",
          next: [`awiki publish ${selector.path}`],
        },
      );
    }
    const { server } = await serverFor(ctx, serverFlag ?? binding.server);
    return {
      server,
      client: await clientFor(ctx, server),
      page: binding.page,
      version: null,
      file: { key, binding },
    };
  }
  const { server } = await serverFor(
    ctx,
    serverFlag,
    selector.kind === "url" ? selector.origin : null,
  );
  const client = await clientFor(ctx, server);
  const version = selector.version ?? null;
  if (selector.kind === "address") {
    const res = await client.request<{ page: Page }>("GET", "/resolve", {
      query: { ref: `awiki://${selector.space}/${selector.slug}` },
    });
    return { server, client, page: res.body.page.id, version, file: null };
  }
  return { server, client, page: selector.id, version, file: null };
}

/** `3`, `v3`, `v_…` for the API's `version` query; a selector's `@…` unless `--version` overrides it. */
export function versionQuery(target: PageTarget, flag: string | undefined): string | undefined {
  if (flag !== undefined) return flag;
  if (!target.version) return undefined;
  return "number" in target.version ? String(target.version.number) : target.version.id;
}

/**
 * A stored body as text, exactly: `Response.text()` drops a leading UTF-8 BOM,
 * which would change the bytes (and sha256) of what `content` and `pull` write.
 */
export async function bodyText(res: Response): Promise<string> {
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(await res.arrayBuffer());
}
