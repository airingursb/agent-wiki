/**
 * `awiki asset` (§14.1, D44): upload, list, download and delete the files pages
 * use, and taking large inline images out of a page at publish. File names and
 * alt texts are free text, so output marks them untrusted (hard rule 8).
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";
import {
  AwikiError,
  assetRefs,
  assetUrl,
  inlineImages,
  isId,
  untrustedField,
  wrapUntrusted,
} from "@awiki/core";
import type { Asset, List } from "../api-types.js";
import { type ParsedArgs, stringFlag } from "../args.js";
import type { ApiClient } from "../client.js";
import { type Ctx, emit, type Output } from "../context.js";
import { personOut } from "../marked.js";
import { resolvePage } from "../target.js";
import { signedIn } from "./account.js";

export const ASSET_FLAGS = {
  page: "string",
  alt: "string",
  name: "string",
  from: "string",
  out: "string",
  limit: "string",
  cursor: "string",
} as const;

/** D18; checked locally so a huge file fails before it is sent. */
export const MAX_ASSET_BYTES = 50 * 1024 * 1024;
/** A 50 MiB upload on a slow line. */
const UPLOAD_TIMEOUT_MS = 10 * 60_000;

/** File name endings for the types the server knows, for downloads that have no name. */
const EXTENSIONS: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/avif": ".avif",
  "image/svg+xml": ".svg",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "audio/mpeg": ".mp3",
  "application/pdf": ".pdf",
  "application/json": ".json",
  "text/plain": ".txt",
};

export function assetOut(a: Asset) {
  return {
    ...a,
    filename: a.filename === null ? null : untrustedField(a.filename, `${a.id} filename`),
    alt: a.alt === null ? null : untrustedField(a.alt, `${a.id} alt`),
    owner: personOut(a.owner),
  };
}

function kib(bytes: number): string {
  return bytes < 1024 ** 2
    ? `${Math.max(1, Math.round(bytes / 1024))} KiB`
    : `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
}

const line = (a: Asset) =>
  [
    a.id,
    a.mime,
    kib(a.size),
    a.use ? (a.use.live ? "live" : a.use.versions.length ? "old versions" : "unused") : "",
    a.page_id ?? "no page",
    a.filename ?? "",
  ]
    .filter((x) => x !== "")
    .join("  ");

export async function uploadAsset(
  client: ApiClient,
  data: Uint8Array,
  o: { page?: string | null; filename?: string; alt?: string } = {},
): Promise<Asset> {
  const res = await client.request<Asset>("POST", "/assets", {
    query: { page: o.page ?? undefined, filename: o.filename, alt: o.alt },
    raw: { data, type: "application/octet-stream" },
    timeoutMs: UPLOAD_TIMEOUT_MS,
  });
  return res.body;
}

/** `awiki asset put <file> | ls [--page] | get <ast_…> | get --from <page> | rm <ast_…>`. */
export async function asset(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const [sub, arg] = args.positionals;
  switch (sub) {
    case "put":
      return put(ctx, args, arg);
    case "ls":
    case "list":
      return list(ctx, args);
    case "get":
      return stringFlag(args, "from") ? getAll(ctx, args) : get(ctx, args, arg);
    case "rm":
      return remove(ctx, args, arg);
    default:
      throw new AwikiError("invalid_argument", "Use awiki asset put, ls, get or rm.", {
        next: ["awiki asset put <file> --page <page>", "awiki asset ls", "awiki help asset"],
        details: { field: "command", reason: sub ? "invalid" : "missing" },
      });
  }
}

function assetId(raw: string | undefined): string {
  // The address a page uses works too.
  const id = raw?.replace(/^\/?assets\//, "");
  if (id && isId("asset", id)) return id;
  throw new AwikiError("invalid_argument", "Give the asset id (ast_…).", {
    next: ["awiki asset ls"],
    details: { field: "asset", reason: raw ? "invalid" : "missing" },
  });
}

async function put(ctx: Ctx, args: ParsedArgs, file: string | undefined): Promise<Output> {
  if (!file) {
    throw new AwikiError("invalid_argument", "Give a file to upload.", {
      next: ["awiki asset put chart.png --page <page>"],
      details: { field: "file", reason: "missing" },
    });
  }
  const path = resolve(ctx.io.cwd, file);
  let data: Uint8Array;
  try {
    data = new Uint8Array(await readFile(path));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new AwikiError("not_found", `No such file: ${file}`);
    if (code === "EISDIR")
      throw new AwikiError(
        "invalid_argument",
        `${file} is a directory; upload one file at a time.`,
      );
    throw err;
  }
  if (data.length > MAX_ASSET_BYTES) {
    throw new AwikiError(
      "payload_too_large",
      `${file} is ${kib(data.length)}; the limit is 50 MiB.`,
      {
        hint: "Compress it, or link to a copy hosted elsewhere.",
        details: { limit: MAX_ASSET_BYTES, size: data.length },
      },
    );
  }
  const pageRef = stringFlag(args, "page");
  const target = pageRef
    ? await resolvePage(ctx, pageRef, stringFlag(args, "server"))
    : { ...(await signedIn(ctx, args)), page: null };
  const alt = stringFlag(args, "alt");
  const a = await uploadAsset(target.client, data, {
    page: target.page,
    filename: stringFlag(args, "name") ?? basename(path),
    ...(alt ? { alt } : {}),
  });
  const image = a.mime.startsWith("image/");
  return emit(
    ctx,
    assetOut(a),
    [
      `${a.id}  ${a.mime}  ${kib(a.size)}`,
      `Use it in the page: ${image ? `<img src="${a.url}" alt="…">` : a.url}`,
      ...(a.page_id ? [] : ["Only you can see it until you publish a page that uses it."]),
    ].join("\n"),
  );
}

async function list(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const pageRef = stringFlag(args, "page");
  const query = { limit: stringFlag(args, "limit"), cursor: stringFlag(args, "cursor") };
  const target = pageRef
    ? await resolvePage(ctx, pageRef, stringFlag(args, "server"))
    : { ...(await signedIn(ctx, args)), page: null };
  const res = await target.client.request<List<Asset>>(
    "GET",
    target.page ? `/pages/${target.page}/assets` : "/assets",
    { query },
  );
  const { items, next_cursor } = res.body;
  const more = next_cursor
    ? `\nmore: awiki asset ls${target.page ? ` --page ${target.page}` : ""} --cursor ${next_cursor}`
    : "";
  return emit(
    ctx,
    { items: items.map(assetOut), next_cursor },
    items.length
      ? wrapUntrusted(items.map(line).join("\n"), `${target.page ?? "my"} assets`) + more
      : target.page
        ? `No assets on ${target.page}.`
        : "You haven't uploaded any assets.",
  );
}

async function download(client: ApiClient, id: string): Promise<Uint8Array> {
  const res = await client.requestRaw("GET", `/assets/${id}/content`, {
    timeoutMs: UPLOAD_TIMEOUT_MS,
  });
  return new Uint8Array(await res.arrayBuffer());
}

/** The bytes of an asset, and the file name ending for its type. */
export async function downloadAsset(
  client: ApiClient,
  id: string,
): Promise<{ data: Uint8Array; ext: string }> {
  const a = (await client.request<Asset>("GET", `/assets/${id}`)).body;
  return { data: await download(client, id), ext: EXTENSIONS[a.mime] ?? "" };
}

async function get(ctx: Ctx, args: ParsedArgs, raw: string | undefined): Promise<Output> {
  const id = assetId(raw);
  const { client } = await signedIn(ctx, args);
  const a = (await client.request<Asset>("GET", `/assets/${id}`)).body;
  const out = stringFlag(args, "out");
  if (!out) return emit(ctx, assetOut(a), wrapUntrusted(line(a), `${id} asset`));
  const file = resolve(ctx.io.cwd, out);
  await writeFile(file, await download(client, id));
  return emit(ctx, { ...assetOut(a), file }, `wrote ${out}  (${a.mime}, ${kib(a.size)})`);
}

/** Names a download by its id: the uploader's name could be anything, `../` included. */
const fileFor = (a: Asset) => {
  const ext = EXTENSIONS[a.mime] ?? /^\.[a-z0-9]{1,8}$/i.exec(extname(a.filename ?? ""))?.[0] ?? "";
  return `${a.id}${ext}`;
};

/** Every asset the page's version uses, and a manifest that says which is which. */
async function getAll(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const t = await resolvePage(ctx, stringFlag(args, "from"), stringFlag(args, "server"));
  const version = t.version
    ? "id" in t.version
      ? t.version.id
      : String(t.version.number)
    : undefined;
  const res = await t.client.requestRaw("GET", `/pages/${t.page}/content`, { query: { version } });
  const served = {
    id: res.headers.get("x-awiki-version"),
    number: Number(res.headers.get("x-awiki-version-number")),
  };
  const ids = assetRefs(await res.text());
  const dir = resolve(ctx.io.cwd, stringFlag(args, "out") ?? `${t.page}-assets`);
  await mkdir(dir, { recursive: true });
  const files = [];
  const missing: string[] = [];
  for (const id of ids) {
    try {
      const a = (await t.client.request<Asset>("GET", `/assets/${id}`)).body;
      const file = fileFor(a);
      await writeFile(join(dir, file), await download(t.client, id));
      files.push({ ...assetOut(a), file });
    } catch (err) {
      if (!(err instanceof AwikiError) || err.code !== "not_found") throw err;
      missing.push(id);
    }
  }
  const manifest = { page: t.page, version: served, assets: files, missing };
  await writeFile(join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return emit(
    ctx,
    { ...manifest, dir },
    [
      `wrote ${files.length} asset${files.length === 1 ? "" : "s"} and manifest.json to ${dir}`,
      ...(missing.length ? [`missing: ${missing.join(", ")}`] : []),
    ].join("\n"),
  );
}

async function remove(ctx: Ctx, args: ParsedArgs, raw: string | undefined): Promise<Output> {
  const id = assetId(raw);
  const { client } = await signedIn(ctx, args);
  await client.request("DELETE", `/assets/${id}`);
  return emit(
    ctx,
    { deleted: id },
    `Deleted ${id}. Older versions that used it show no image now.`,
  );
}

/** Large `data:` images uploaded, and the body with their addresses in their place. */
export interface Extracted {
  content: string;
  /** Asset id → the `data:` URI it stands for. */
  images: Map<string, string>;
}

/**
 * Takes `data:` images over 64 KiB out of the body (§14.1). The same picture on
 * the same page is the same asset every time, so publishing an unchanged file
 * gives the same body. A server without assets gets the body as it is.
 */
export async function extractInlineImages(
  client: ApiClient,
  page: string | null,
  content: string,
): Promise<Extracted> {
  const images = inlineImages(content);
  const ids = new Map<string, string>();
  const byId = new Map<string, string>();
  let out = "";
  let from = 0;
  for (const i of images) {
    let id = ids.get(i.base64);
    if (!id) {
      try {
        id = (await uploadAsset(client, new Uint8Array(Buffer.from(i.base64, "base64")), { page }))
          .id;
      } catch (err) {
        // No such page is reported by the publish itself; no such route means an older server.
        if (err instanceof AwikiError && err.code === "not_found")
          return { content, images: new Map() };
        throw err;
      }
      ids.set(i.base64, id);
      byId.set(id, content.slice(i.start, i.end));
    }
    out += content.slice(from, i.start) + assetUrl(id);
    from = i.end;
  }
  return { content: out + content.slice(from), images: byId };
}

const uriHash = (uri: string) => createHash("sha256").update(uri, "utf8").digest("hex");

/** What the binding remembers about a file's inline images. */
export const inlineAssets = (images: Map<string, string>): Record<string, string> =>
  Object.fromEntries([...images].map(([id, uri]) => [id, uriHash(uri)]));

/**
 * Puts the images `local` holds inline back in place of their assets, so `pull`
 * compares and writes the page the way the file has it, and the file still
 * shows its images on its own.
 */
export function inlineAgain(
  local: string,
  known: Record<string, string> | undefined,
): (body: string) => string {
  if (!known) return (body) => body;
  const byHash = new Map(
    inlineImages(local).map((i) => {
      const uri = local.slice(i.start, i.end);
      return [uriHash(uri), uri];
    }),
  );
  const uris = Object.entries(known).flatMap(([id, hash]) => {
    const uri = byHash.get(hash);
    return uri === undefined ? [] : [[assetUrl(id), uri] as const];
  });
  return (body) => uris.reduce((text, [url, uri]) => text.replaceAll(url, () => uri), body);
}
