/**
 * The publish path (§7.3): validate, store the blob, then create the page
 * and/or append a version in one transaction with its event.
 */
import {
  type Actor,
  APP_MAX_BYTES,
  type AppManifest,
  type AppManifestInput,
  AwikiError,
  appFileMime,
  appManifestText,
  assetRefs,
  canCreateIn,
  editDenial,
  isSlideDeck,
  manageDenial,
  type PageLink,
  renderPage,
} from "@awiki/core";
import { hashPassword } from "./auth/password.js";
import type { BlobStore } from "./blobs/index.js";
import { sha256Hex } from "./blobs/index.js";
import type { ServerConfig } from "./config.js";
import type { PagesTable, SpacesTable, VersionsTable } from "./db/schema.js";
import { denialError } from "./http/pages.js";
import { lockSpace, overQuota, spaceBytes, spaceQuota } from "./http/space-quota.js";
import { linkFiles, usableFiles } from "./store/app-files.js";
import { linkAssets } from "./store/assets.js";
import { recordBlob } from "./store/blobs.js";
import type { Ctx } from "./store/context.js";
import { appendEvent } from "./store/events.js";
import { setPageLinks } from "./store/page-links.js";
import {
  dropAlias,
  getPage,
  insertPage,
  loadPageAccess,
  slugState,
  uniqueSlug,
} from "./store/pages.js";
import { getSpace, spaceRole } from "./store/spaces.js";
import { appendVersion, getVersion, type Provenance } from "./store/versions.js";

/** 10 MiB (D18). */
export const MAX_BODY_BYTES = 10 * 1024 * 1024;

export type Kind = "html" | "md" | "slides" | "app";

export interface PublishInput {
  /** The body; for an app, its manifest's text (`appBody`). */
  content: string;
  /** Web app pages only (§14.4). */
  app?: AppBody;
  kind?: Kind;
  title?: string;
  note?: string;
  /** Client-supplied provenance, already validated (`parseProvenance`). */
  provenance: Record<string, unknown>;
}

export interface Writer {
  actor: Extract<Actor, { kind: "user" }>;
  tokenId: string | null;
  via: "cli" | "mcp" | "web" | "api";
}

export interface StoredBody {
  bytes: Uint8Array;
  sha256: string;
}

/** Size check and blob write; outside the transaction, idempotent (§7.3 step 3). */
export async function storeBody(blobs: BlobStore, content: string): Promise<StoredBody> {
  const bytes = new TextEncoder().encode(content);
  if (bytes.byteLength > MAX_BODY_BYTES) {
    throw new AwikiError(
      "payload_too_large",
      `The body is ${bytes.byteLength} bytes; the limit is ${MAX_BODY_BYTES}.`,
      {
        hint: "Move large images into assets, or split the page.",
        details: { limit: MAX_BODY_BYTES, size: bytes.byteLength },
      },
    );
  }
  const sha256 = sha256Hex(bytes);
  await blobs.put(bytes);
  return { bytes, sha256 };
}

export interface AppBody {
  manifest: AppManifest;
  /** The entry file's `<title>`. */
  title: string | null;
  /** Where the space quotas come from. */
  config: ServerConfig;
}

function missingFiles(missing: string[]): AwikiError {
  const n = missing.length;
  return new AwikiError(
    "invalid_argument",
    `${n} of the app's files ${n === 1 ? "hasn't" : "haven't"} been uploaded.`,
    {
      hint: "Upload them with `PUT /blobs/<sha256>` first; `awiki publish <dir> --app` does this.",
      details: { field: "manifest", reason: "missing_files", missing: missing.slice(0, 100) },
    },
  );
}

const hashesOf = (m: { files: Record<string, { sha256: string }> }) => [
  ...new Set(Object.values(m.files).map((f) => f.sha256)),
];

/**
 * Turns a client's manifest into the body to store: adds sizes and types, and
 * refuses files the writer may not name (D45). `pageId`: the page being
 * updated, or null for a new one. The publish checks again in its transaction.
 */
export async function appBody(
  ctx: Ctx,
  blobs: BlobStore,
  config: ServerConfig,
  o: { userId: string; pageId: string | null },
  input: AppManifestInput,
): Promise<{ content: string; app: AppBody }> {
  const hashes = hashesOf(input);
  const have = await usableFiles(ctx, o, hashes);
  const missing = hashes.filter((h) => !have.has(h));
  if (missing.length > 0) throw missingFiles(missing);
  const files: AppManifest["files"] = {};
  let total = 0;
  for (const [path, { sha256 }] of Object.entries(input.files)) {
    const size = have.get(sha256) as number;
    total += size;
    files[path] = { sha256, size, mime: appFileMime(path) };
  }
  if (total > APP_MAX_BYTES) {
    throw new AwikiError(
      "payload_too_large",
      `The app is ${total} bytes; the limit is ${APP_MAX_BYTES}.`,
      {
        hint: "Leave out files the app doesn't load, or link to large ones hosted elsewhere.",
        details: { limit: APP_MAX_BYTES, size: total },
      },
    );
  }
  const manifest: AppManifest = { entry: input.entry, spa: input.spa, files };
  const entry = await blobs.get((files[input.entry] as { sha256: string }).sha256);
  const title = entry ? renderPage("html", new TextDecoder().decode(entry)).title : null;
  return { content: appManifestText(manifest), app: { manifest, title, config } };
}

/** Records a new app version's files; throws when they take the space over its quota. */
async function linkApp(
  ctx: Ctx,
  w: Writer,
  page: PagesTable,
  versionId: string,
  app: AppBody,
): Promise<void> {
  const hashes = hashesOf(app.manifest);
  const o = { userId: w.actor.userId, pageId: page.id };
  const have = await usableFiles(ctx, o, hashes);
  const missing = hashes.filter((h) => !have.has(h));
  if (missing.length > 0) throw missingFiles(missing);
  const space = await getSpace(ctx, page.space_id);
  if (!space) throw new AwikiError("internal", "The space is missing.");
  await lockSpace(ctx, space.id);
  const used = await spaceBytes(ctx, space.id);
  await linkFiles(ctx, versionId, hashes);
  const after = await spaceBytes(ctx, space.id);
  const limit = spaceQuota(app.config, space);
  // A space already over its quota can still publish a version that adds nothing.
  if (after > limit && after > used)
    throw overQuota({ space, limit, used, size: after - used, what: "this app adds" });
}

/** §7.5: an explicit kind is checked; otherwise `.md` sources are Markdown, slide decks are slides. */
export function detectKind(input: PublishInput): Kind {
  if (input.app) return "app";
  if (input.kind) {
    if (input.kind === "slides" && !isSlideDeck(input.content)) {
      throw new AwikiError("invalid_argument", "This body is not a slide deck.", {
        hint: 'Slides need at least two top-level <section class="slide"> elements; or publish as html.',
        details: { field: "kind", reason: "not_slides" },
      });
    }
    return input.kind;
  }
  const source = typeof input.provenance.source === "string" ? input.provenance.source : "";
  if (/\.(md|markdown)$/i.test(source)) return "md";
  return isSlideDeck(input.content) ? "slides" : "html";
}

function baseName(source: unknown): string | null {
  if (typeof source !== "string" || source === "") return null;
  const name = source.split(/[\\/]/).pop() ?? "";
  const stem = name.replace(/\.[^.]+$/, "");
  return stem || null;
}

function provenanceFor(w: Writer, input: PublishInput, forced: boolean): Provenance {
  return {
    ...input.provenance,
    actor_id: w.actor.userId,
    token_id: w.tokenId,
    via: w.via,
    forced,
  } as Provenance;
}

export interface CreateInput extends PublishInput {
  space: SpacesTable;
  slug?: string;
  visibility?: PagesTable["visibility"];
  password?: string;
  links?: PageLink[];
}

export interface PublishOutcome {
  page: PagesTable;
  version: VersionsTable;
  unchanged: boolean;
  /** Assets the body names that readers won't see (D44). */
  missingAssets: string[];
}

/** `POST /pages` (§7.3 create branch). Run in a transaction, after `storeBody`. */
export async function createPage(
  ctx: Ctx,
  w: Writer,
  input: CreateInput,
  body: StoredBody,
): Promise<PublishOutcome> {
  const role = await spaceRole(ctx, input.space, w.actor.userId);
  const spaceAccess = {
    id: input.space.id,
    kind: input.space.kind,
    ownerId: input.space.owner_id,
    role,
  };
  if (!canCreateIn(w.actor, spaceAccess)) {
    throw new AwikiError("forbidden", `You can't create pages in ${input.space.name}.`, {
      hint: "Publish to your personal space, or ask a space admin to make you an editor.",
      details: {
        need: "write",
        ...(w.actor.token && !w.actor.token.scopes.includes("write") ? { reason: "scope" } : {}),
      },
    });
  }
  const kind = detectKind(input);
  const title =
    input.title ??
    (input.app ? input.app.title : renderPage(kind, input.content).title) ??
    baseName(input.provenance.source) ??
    "Untitled";

  let slug: string;
  if (input.slug !== undefined) {
    const s = await slugState(ctx, input.space.id, input.slug);
    if (s.state === "taken") {
      throw new AwikiError("conflict", `awiki://${input.space.name}/${input.slug} is taken.`, {
        hint: "Choose another slug, or publish a new version of that page.",
        next: [`awiki publish <file> --slug <another-slug>`],
        details: {
          reason: "slug_taken",
          page: { id: s.page.id, address: `awiki://${input.space.name}/${input.slug}` },
        },
      });
    }
    // An explicit slug takes over an alias (D13).
    if (s.state === "aliased") await dropAlias(ctx, input.space.id, input.slug);
    slug = input.slug;
  } else {
    slug = await uniqueSlug(ctx, input.space.id, title);
  }

  const visibility = input.visibility ?? input.space.default_visibility;
  if ((visibility === "password") !== (input.password !== undefined)) {
    throw new AwikiError(
      "invalid_argument",
      visibility === "password"
        ? "A password page needs `password`."
        : "`password` is only for visibility `password`.",
      { details: { field: "password", reason: "visibility" } },
    );
  }
  const passwordHash = input.password !== undefined ? await hashPassword(input.password) : null;

  await recordBlob(ctx, body.sha256, body.bytes.byteLength);
  const page = await insertPage(ctx, {
    spaceId: input.space.id,
    slug,
    title,
    kind,
    ownerId: w.actor.userId,
    visibility,
    passwordHash,
  });
  const version = await appendVersion(ctx, page, {
    kind,
    title,
    bodySha256: body.sha256,
    bodySize: body.bytes.byteLength,
    note: input.note ?? null,
    authorId: w.actor.userId,
    tokenId: w.tokenId,
    baseVersionId: null,
    forced: false,
    provenance: provenanceFor(w, input, false),
  });
  if (input.app) await linkApp(ctx, w, page, version.id, input.app);
  const missingAssets = await linkAssets(ctx, w.actor, page, version.id, assetRefs(input.content));
  if (input.links) await setPageLinks(ctx, page.id, input.links, w.actor.userId);
  const live = (await getPage(ctx, page.id)) as PagesTable;
  await appendEvent(ctx, {
    type: "page.created",
    pageId: page.id,
    actorId: w.actor.userId,
    payload: {
      page: page.id,
      version: { id: version.id, number: version.number },
      note: version.note,
    },
  });
  return { page: live, version, unchanged: false, missingAssets };
}

/** Adds the message and `next` commands of §7.4 to the store's `stale_base` conflict. */
function staleBaseWithNext(err: unknown, pageId: string, app: boolean): unknown {
  if (!(err instanceof AwikiError) || err.code !== "conflict") return err;
  const d = (err.details ?? {}) as {
    reason?: string;
    base?: { number: number } | null;
    live?: { number: number } | null;
  };
  if (d.reason !== "stale_base") return err;
  const from = d.base?.number;
  const to = d.live?.number;
  return new AwikiError(
    "conflict",
    to !== undefined
      ? `${pageId} changed since ${from !== undefined ? `v${from}` : "your base"}: the live version is v${to}.`
      : err.message,
    {
      hint: app
        ? `Someone published another build. Check that yours includes their changes, then publish again${to !== undefined ? ` with --base v${to}` : ""}; or pass --force to overwrite.`
        : `Pull the live version, merge your changes, then publish again${to !== undefined ? ` with --base v${to}` : ""}; or pass --force to overwrite.`,
      next: [
        app ? `awiki versions ${pageId}` : `awiki pull ${pageId}`,
        ...(from !== undefined && to !== undefined
          ? [`awiki diff ${pageId} --from ${from} --to ${to}`]
          : []),
      ],
      ...(err.details ? { details: err.details } : {}),
      retryable: err.retryable,
    },
  );
}

export interface UpdateInput extends PublishInput {
  baseVersion?: string;
  force: boolean;
  visibility?: PagesTable["visibility"];
}

/** `POST /pages/:id/versions` (§7.3 update branch, §7.4, §7.7). Run in a transaction, after `storeBody`. */
export async function publishVersion(
  ctx: Ctx,
  w: Writer,
  pageId: string,
  input: UpdateInput,
  body: StoredBody,
): Promise<PublishOutcome> {
  if (input.baseVersion === undefined && !input.force) {
    throw new AwikiError(
      "invalid_argument",
      "Say which version you started from, or force the publish.",
      {
        hint: "Pass the live version you last saw as base_version; `awiki publish` does this from the file's binding.",
        next: [`awiki publish <file> --base <version>`, `awiki pull ${pageId}`],
        details: { field: "base_version", reason: "missing" },
      },
    );
  }
  const loaded = await loadPageAccess(ctx, w.actor, pageId);
  if (!loaded) throw denialError({ code: "not_found" }, { id: pageId } as PagesTable);
  const denial = editDenial(w.actor, loaded.access);
  if (denial) throw denialError(denial, loaded.page);
  if (input.visibility !== undefined && input.visibility !== loaded.page.visibility) {
    const m = manageDenial(w.actor, loaded.access, "share");
    if (m) throw denialError(m, loaded.page);
    if (input.visibility === "password" && loaded.page.password_hash === null) {
      throw new AwikiError(
        "invalid_argument",
        "Set a password with `PATCH /pages/:id` before making the page password-protected.",
        {
          details: { field: "visibility", reason: "password_missing" },
        },
      );
    }
  }

  const page = loaded.page;
  const live = page.live_version_id ? await getVersion(ctx, page.live_version_id) : undefined;
  const kind =
    input.kind ?? (input.app || live?.kind === "app" ? undefined : live?.kind) ?? detectKind(input);
  if (input.kind) detectKind(input); // validates an explicit slides kind
  const title = input.title ?? live?.title ?? page.title;

  // §7.7: identical body, kind and title → nothing to publish (a note alone doesn't count).
  if (
    live &&
    live.body_sha256 === body.sha256 &&
    live.kind === kind &&
    live.title === title &&
    (input.visibility === undefined || input.visibility === page.visibility)
  ) {
    // An asset may have been uploaded or shared since: publishing again picks it up.
    const missingAssets = await linkAssets(ctx, w.actor, page, live.id, assetRefs(input.content));
    return { page, version: live, unchanged: true, missingAssets };
  }

  await recordBlob(ctx, body.sha256, body.bytes.byteLength);
  let version: VersionsTable;
  try {
    version = await appendVersion(ctx, page, {
      kind,
      title,
      bodySha256: body.sha256,
      bodySize: body.bytes.byteLength,
      note: input.note ?? null,
      authorId: w.actor.userId,
      tokenId: w.tokenId,
      baseVersionId: input.baseVersion ?? null,
      forced: input.force,
      provenance: provenanceFor(w, input, input.force),
    });
  } catch (err) {
    throw staleBaseWithNext(err, page.id, input.app !== undefined);
  }
  if (input.visibility !== undefined && input.visibility !== page.visibility) {
    const clear = input.visibility !== "password" ? { password_hash: null } : {};
    await ctx.q
      .updateTable("pages")
      .set({ visibility: input.visibility, ...clear })
      .where("id", "=", page.id)
      .execute();
  }
  if (input.app) await linkApp(ctx, w, page, version.id, input.app);
  const missingAssets = await linkAssets(ctx, w.actor, page, version.id, assetRefs(input.content));
  const updated = (await getPage(ctx, page.id)) as PagesTable;
  await appendEvent(ctx, {
    type: "page.published",
    pageId: page.id,
    actorId: w.actor.userId,
    payload: {
      page: page.id,
      version: { id: version.id, number: version.number },
      note: version.note,
      forced: input.force,
      unchanged: false,
    },
  });
  return { page: updated, version, unchanged: false, missingAssets };
}
