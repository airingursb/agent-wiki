import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { AwikiError, inlineImages, isId, parseSelector } from "@awiki/core";
import {
  type Page,
  type PageKind,
  PUBLISHABLE_KINDS,
  type PublishResult,
  type Version,
  type VersionRef,
  VISIBILITIES,
  type Visibility,
} from "../api-types.js";
import { type AppDir, readAppDir, uploadAppFiles } from "../app-dir.js";
import { boolFlag, listFlag, type ParsedArgs, stringFlag } from "../args.js";
import { type Binding, bindingKey, getBinding, saveBaseCopy, saveBinding } from "../bindings.js";
import { type ApiClient, ApiError } from "../client.js";
import { normalizeServer } from "../config.js";
import { type Ctx, clientFor, emit, type Output, serverFor } from "../context.js";
import { notSignedIn } from "../credentials.js";
import { pageOut, versionOut } from "../marked.js";
import { collectProvenance, PROVENANCE_MODES, type ProvenanceMode } from "../provenance.js";
import { extractInlineImages, inlineAssets } from "./asset.js";
import { folderSpace, resolveFolder } from "./folder.js";
import { addLinks, parseLinks } from "./link.js";
import { openNotes, postNotes } from "./review-notes.js";

export const PUBLISH_FLAGS = {
  stdin: "boolean",
  title: "string",
  slug: "string",
  space: "string",
  folder: "string",
  note: "string",
  link: "list",
  "with-review-notes": "boolean",
  kind: "string",
  visibility: "string",
  page: "string",
  base: "string",
  force: "boolean",
  "keep-inline-images": "boolean",
  app: "boolean",
  entry: "string",
  spa: "boolean",
  "dry-run": "boolean",
  provenance: "string",
} as const;

/** Page body limit (D18). Checked locally so a 50 MB mistake fails fast. */
export const MAX_BODY_BYTES = 10 * 1024 * 1024;

interface Target {
  server: string;
  /** Null: create a new page. */
  page: string | null;
  base: VersionRef | null;
  binding: Binding | null;
}

/**
 * `awiki publish <file>` / `--stdin` (§10.4). An unbound file creates a page;
 * a bound file publishes a new version on top of the version it is bound to,
 * so someone else's edit is never overwritten without `--force`.
 */
export async function publish(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const fromStdin = boolFlag(args, "stdin");
  const file = args.positionals[0];
  if (fromStdin === (file !== undefined)) {
    throw new AwikiError("invalid_argument", "Give a file to publish, or --stdin.", {
      next: ["awiki publish report.html", "cat out.html | awiki publish --stdin --page <page>"],
    });
  }
  if (args.positionals.length > 1) {
    throw new AwikiError("invalid_argument", "Publish one file at a time.");
  }

  const key = file ? await bindingKey(file, ctx.io.cwd) : null;
  const app = await appSource(ctx, args, file, key);
  const source = app
    ? ""
    : fromStdin
      ? await ctx.io.readStdin()
      : await readSource(ctx, file as string);
  const keepImages = app !== null || boolFlag(args, "keep-inline-images");
  const images = keepImages ? [] : inlineImages(source);
  // What is left once they are taken out decides whether the page is too large.
  const size = app
    ? app.size
    : Buffer.byteLength(source, "utf8") - images.reduce((n, i) => n + (i.end - i.start), 0);
  if (!app && size > MAX_BODY_BYTES) {
    throw new AwikiError("payload_too_large", `The page is ${size} bytes; the limit is 10 MiB.`, {
      hint: "Move large images and data out of the page (`awiki asset put`), or split it.",
    });
  }
  const sha256 = app?.sha256 ?? createHash("sha256").update(source, "utf8").digest("hex");
  const kind = app ? "app" : parseKind(args);
  const visibility = parseVisibility(args);
  const provenanceMode = parseProvenanceMode(args);
  const links = parseLinks(listFlag(args, "link"));
  const force = boolFlag(args, "force");

  const withNotes = boolFlag(args, "with-review-notes");
  if (withNotes && !key) {
    throw new AwikiError("invalid_argument", "--with-review-notes needs a file, not --stdin.", {
      details: { field: "with-review-notes", reason: "stdin" },
    });
  }
  // Read before publishing, so a broken notes file fails first.
  const notes = withNotes && key ? await openNotes(key) : [];

  const target = await resolveTarget(ctx, args, key);
  if (target.page && (stringFlag(args, "slug") || stringFlag(args, "space"))) {
    throw new AwikiError("invalid_argument", "--slug and --space only apply to a new page.", {
      hint: "To rename or move an existing page use `awiki mv`.",
    });
  }

  const client = await clientFor(ctx, target.server);
  if (!client.hasToken) throw notSignedIn(target.server);
  const base = target.page ? await baseVersionId(client, target, args, force) : null;
  // Resolve --folder before writing anything, so a typo fails fast (D31).
  const folderPath = stringFlag(args, "folder");
  const folderId = folderPath
    ? (
        await resolveFolder(
          client,
          await folderSpace(client, stringFlag(args, "space")),
          folderPath,
        )
      ).folder.id
    : null;

  if (boolFlag(args, "dry-run")) {
    const plan = {
      dry_run: true,
      action: target.page ? "update" : "create",
      server: target.server,
      page: target.page,
      base,
      force,
      kind: kind ?? null,
      title: stringFlag(args, "title") ?? null,
      size,
      sha256,
      unchanged_locally: (target.binding?.source_sha256 ?? target.binding?.sha256) === sha256,
      ...(images.length ? { inline_images: images.length } : {}),
      ...(app
        ? {
            app: {
              entry: app.manifest.entry,
              spa: app.manifest.spa,
              files: Object.keys(app.manifest.files).length,
            },
          }
        : {}),
      ...(withNotes ? { review_notes: { open: notes.length } } : {}),
    };
    const what = target.page
      ? `update ${target.page} on top of ${base ?? "the live version (forced)"}`
      : "create a new page";
    return emit(
      ctx,
      plan,
      `Would ${what} on ${target.server} (${size} bytes). Nothing was published.`,
    );
  }

  const { content, images: extracted } = keepImages
    ? { content: source, images: new Map<string, string>() }
    : await extractInlineImages(client, target.page, source);
  const uploaded = app ? await uploadAppFiles(client, target.page, app) : 0;
  const provenance = await collectProvenance({
    mode: provenanceMode,
    env: ctx.io.env,
    cwd: ctx.io.cwd,
    source: file,
    hostname: ctx.io.hostname,
    paths: ctx.paths,
    client: ctx.io.client,
  });
  const fields: Record<string, unknown> = app
    ? { manifest: app.manifest, provenance }
    : { content, provenance };
  const title = stringFlag(args, "title");
  if (title) fields.title = title;
  const note = stringFlag(args, "note");
  if (note) fields.note = note;
  if (kind && !app) fields.kind = kind;
  if (visibility) fields.visibility = visibility;

  let result: PublishResult;
  if (target.page) {
    const body: Record<string, unknown> = { ...fields, force };
    if (base) body.base_version = base;
    result = await sendWithConflictHelp(client, target.page, body, file, base);
    if (folderId) {
      await client.request(
        "PUT",
        `/folders/${folderId}/pages/${encodeURIComponent(result.page.id)}`,
      );
    }
    if (links.length) result.page = await addLinks(client, result.page, links);
  } else {
    const slug = stringFlag(args, "slug");
    if (slug) fields.slug = slug;
    const space = stringFlag(args, "space");
    if (space) fields.space = space;
    if (folderId) fields.folder = folderId;
    if (links.length) fields.links = links;
    result = (
      await client.request<PublishResult>("POST", "/pages", { body: fields, idempotent: true })
    ).body;
  }

  if (key) {
    if (!app) await saveBaseCopy(ctx.paths, result.version.sha256, content);
    await saveBinding(ctx.paths, key, {
      server: target.server,
      page: result.page.id,
      version: { id: result.version.id, number: result.version.number },
      sha256: result.version.sha256,
      ...(extracted.size ? { source_sha256: sha256, inline_assets: inlineAssets(extracted) } : {}),
      ...(app
        ? { source_sha256: sha256, app: { entry: app.manifest.entry, spa: app.manifest.spa } }
        : {}),
      updated_at: ctx.io.now(),
    });
  }

  const reviewNotes =
    withNotes && key ? await postNotes(ctx, client, key, result, notes) : undefined;

  const human = result.unchanged
    ? `unchanged (v${result.version.number})  ${result.page.url}`
    : `published v${result.version.number}${result.version.forced ? " (forced)" : ""}  ${result.page.url}`;
  const missing = result.missing_assets ?? [];
  const files = app ? Object.keys(app.manifest.files).length : 0;
  const lines = [
    human,
    ...(app ? [`${files} file${files === 1 ? "" : "s"}, ${uploaded} uploaded`] : []),
    ...(app?.rootUrls ? [`warning: ${ROOT_URLS}`] : []),
    ...(extracted.size
      ? [`moved ${extracted.size} large inline image${extracted.size === 1 ? "" : "s"} to assets`]
      : []),
    ...(missing.length
      ? [`warning: readers won't see ${missing.join(", ")}: missing, deleted or not yours to read`]
      : []),
    ...(reviewNotes ? [`review notes posted: ${reviewNotes.posted}`] : []),
  ];
  return emit(
    ctx,
    {
      ...result,
      page: pageOut(result.page),
      version: versionOut(result.version, `${result.page.address}@${result.version.number}`),
      binding: key,
      ...(extracted.size ? { extracted_assets: [...extracted.keys()] } : {}),
      ...(app ? { app: { files, uploaded }, warnings: app.rootUrls ? [ROOT_URLS] : [] } : {}),
      ...(reviewNotes ? { review_notes: reviewNotes } : {}),
    },
    lines.join("\n"),
  );
}

const ROOT_URLS =
  "the app loads its files from the root of the site. HTML and CSS were adjusted, but scripts that load more files may fail: build with relative addresses, like `vite build --base=./`.";

const isDirectory = (path: string) =>
  stat(path).then(
    (s) => s.isDirectory(),
    () => false,
  );

/** Flags that say something about a page body, which an app doesn't have. */
const NOT_FOR_APPS = ["kind", "with-review-notes", "keep-inline-images"] as const;

/**
 * The web app to publish, or null for an ordinary page. `--app` starts from the
 * flags given; a directory published before keeps its entry and `--spa`
 * when it is published again without it.
 */
async function appSource(
  ctx: Ctx,
  args: ParsedArgs,
  file: string | undefined,
  key: string | null,
): Promise<AppDir | null> {
  const wanted = boolFlag(args, "app");
  const directory = key !== null && (await isDirectory(key));
  const bad = (message: string, field: string, hint?: string) =>
    new AwikiError("invalid_argument", message, {
      ...(hint ? { hint } : {}),
      details: { field, reason: "app" },
    });
  if (!directory) {
    if (wanted) {
      if (!file) throw bad("--app needs a directory, not --stdin.", "app");
      if (!(await stat(key as string).catch(() => null)))
        throw new AwikiError("not_found", `No such directory: ${file}`);
      throw bad(`--app needs a directory; ${file} is a file.`, "app");
    }
    for (const flag of ["entry", "spa"] as const)
      if (args.flags.has(flag)) throw bad(`--${flag} only goes with --app.`, flag);
    return null;
  }
  const last = (await getBinding(ctx.paths, key))?.app;
  if (!wanted && !last) {
    throw new AwikiError("invalid_argument", `${file} is a directory.`, {
      hint: "Add --app to publish it as a web app, or give one HTML or Markdown file.",
      next: [`awiki publish ${file} --app`],
      details: { field: "file", reason: "directory" },
    });
  }
  for (const flag of NOT_FOR_APPS)
    if (args.flags.has(flag)) throw bad(`--${flag} doesn't apply to a web app.`, flag);
  return readAppDir(key, {
    entry: stringFlag(args, "entry") ?? (wanted ? undefined : last?.entry) ?? "index.html",
    spa: boolFlag(args, "spa") || (!wanted && last?.spa === true),
  });
}

async function readSource(ctx: Ctx, file: string): Promise<string> {
  try {
    return await readFile(await bindingKey(file, ctx.io.cwd), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new AwikiError("not_found", `No such file: ${file}`);
    }
    throw err;
  }
}

/** Works out the server, page and base from the binding, `--page`, `--base` and `--server`. */
async function resolveTarget(ctx: Ctx, args: ParsedArgs, key: string | null): Promise<Target> {
  const binding = key ? await getBinding(ctx.paths, key) : null;
  const pageFlag = stringFlag(args, "page");
  const serverFlag = stringFlag(args, "server");

  if (!pageFlag) {
    if (binding) {
      if (serverFlag && normalizeServer(serverFlag) !== binding.server) {
        throw new AwikiError(
          "invalid_argument",
          `This file is bound to a page on ${binding.server}.`,
          {
            hint: "Drop --server, or publish a copy of the file to create a page elsewhere.",
          },
        );
      }
      return { server: binding.server, page: binding.page, base: binding.version, binding };
    }
    const { server } = await serverFor(ctx, serverFlag);
    return { server, page: null, base: null, binding: null };
  }

  const selector = parseSelector(pageFlag);
  if (selector.kind === "file") {
    throw new AwikiError("invalid_argument", "--page takes a page id, address or URL, not a file.");
  }
  const origin = selector.kind === "url" ? selector.origin : null;
  const { server } = await serverFor(ctx, serverFlag, origin);
  let page: string;
  if (selector.kind === "id" || selector.kind === "url") page = selector.id;
  else {
    const client = await clientFor(ctx, server);
    const res = await client.request<{ page: Page }>("GET", "/resolve", {
      query: { ref: `awiki://${selector.space}/${selector.slug}` },
    });
    page = res.body.page.id;
  }
  const sameBinding = binding && binding.page === page && binding.server === server;
  return {
    server,
    page,
    base: sameBinding ? binding.version : null,
    binding: sameBinding ? binding : null,
  };
}

/** The `base_version` id to send: `--base`, else the binding's; `--force` may go without. */
async function baseVersionId(
  client: ApiClient,
  target: Target,
  args: ParsedArgs,
  force: boolean,
): Promise<string | null> {
  const flag = stringFlag(args, "base");
  if (flag) {
    const raw = flag.startsWith("@") ? flag.slice(1) : flag;
    if (isId("version", raw)) return raw;
    const m = /^v?(\d+)$/.exec(raw);
    if (!m) {
      throw new AwikiError("invalid_argument", `Bad --base "${flag}".`, {
        hint: "Use a version number (3, v3) or a version id (v_…).",
      });
    }
    const res = await client.request<{ version: Version }>(
      "GET",
      `/pages/${encodeURIComponent(target.page as string)}`,
      { query: { version: m[1] } },
    );
    return res.body.version.id;
  }
  if (target.base) return target.base.id;
  if (force) return null;
  throw new AwikiError("invalid_argument", `Publishing to ${target.page} needs a base version.`, {
    hint: "Say which version your file is based on, or overwrite with --force (recorded in the history).",
    next: [`awiki versions ${target.page}`, "awiki publish … --base <version>"],
  });
}

async function sendWithConflictHelp(
  client: ApiClient,
  page: string,
  body: Record<string, unknown>,
  file: string | undefined,
  base: string | null,
): Promise<PublishResult> {
  try {
    const res = await client.request<PublishResult>(
      "POST",
      `/pages/${encodeURIComponent(page)}/versions`,
      { body, idempotent: true },
    );
    return res.body;
  } catch (err) {
    if (err instanceof ApiError && err.code === "conflict" && err.next.length === 0) {
      const live = (err.details?.live as { number?: number } | undefined)?.number;
      const next = [`awiki pull ${file ?? page}`];
      if (base && live) next.push(`awiki diff ${page} --from ${base} --to ${live}`);
      next.push(`awiki publish ${file ?? `--stdin --page ${page}`} --force`);
      throw new ApiError({ ...err.toJSON().error, next }, err.httpStatus, err.requestId);
    }
    throw err;
  }
}

function parseKind(args: ParsedArgs): PageKind | undefined {
  const kind = stringFlag(args, "kind");
  if (kind === undefined) return undefined;
  if (!PUBLISHABLE_KINDS.includes(kind as PageKind)) {
    throw new AwikiError(
      "invalid_argument",
      `--kind must be one of ${PUBLISHABLE_KINDS.join(", ")}.`,
      {
        hint: "Publish a web app's build directory with --app.",
      },
    );
  }
  return kind as PageKind;
}

function parseVisibility(args: ParsedArgs): Visibility | undefined {
  const visibility = stringFlag(args, "visibility");
  if (visibility === undefined) return undefined;
  if (!VISIBILITIES.includes(visibility as Visibility)) {
    throw new AwikiError(
      "invalid_argument",
      `--visibility must be one of ${VISIBILITIES.join(", ")}.`,
    );
  }
  if (visibility === "password") {
    throw new AwikiError(
      "invalid_argument",
      "Password pages are set up with `awiki share`, not publish.",
      {
        hint: "Publish first, then set the password with `awiki share <page> --visibility password`.",
      },
    );
  }
  return visibility as Visibility;
}

function parseProvenanceMode(args: ParsedArgs): ProvenanceMode {
  const mode = stringFlag(args, "provenance") ?? "default";
  if (!PROVENANCE_MODES.includes(mode as ProvenanceMode)) {
    throw new AwikiError(
      "invalid_argument",
      `--provenance must be one of ${PROVENANCE_MODES.join(", ")}.`,
    );
  }
  return mode as ProvenanceMode;
}
