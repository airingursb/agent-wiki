/**
 * The rendition of a version (§13.1), as the read routes see it: the stored
 * copy when the render job has made one for this renderer, otherwise computed
 * from the body on the spot (D42). Both give the same result, because
 * rendering is a pure function of the body, kind and renderer.
 */
import { AwikiError, type Rendition, renderPage, VERSION } from "@awiki/core";
import type { BlobStore } from "./blobs/index.js";
import type { VersionsTable } from "./db/schema.js";
import type { Ctx } from "./store/context.js";
import { json } from "./store/context.js";
import { getRenditionRow } from "./store/renditions.js";

/** Stored with each rendition; a stored copy from another renderer is not used. */
export const RENDERER = `core@${VERSION}`;

type RenderVersion = Pick<VersionsTable, "id" | "kind" | "body_sha256">;

/** Renders the version's body. Throws `unavailable` when the body is missing. */
export async function computeRendition(
  blobs: BlobStore,
  v: Pick<VersionsTable, "kind" | "body_sha256">,
): Promise<Rendition> {
  const bytes = await blobs.get(v.body_sha256);
  if (!bytes) {
    throw new AwikiError(
      "unavailable",
      "The body of this version is missing from the blob store.",
      {
        hint: "An operator should check the blob store (`awiki server verify`).",
      },
    );
  }
  return renderPage(v.kind, new TextDecoder().decode(bytes));
}

/** The stored rendition of a version, or undefined when there is none usable. */
export async function storedRendition(
  ctx: Ctx,
  blobs: BlobStore,
  versionId: string,
): Promise<Rendition | undefined> {
  const row = await getRenditionRow(ctx, versionId);
  if (!row || row.renderer !== RENDERER) return undefined;
  const [markdown, data] = await Promise.all([
    blobs.get(row.markdown_sha256),
    blobs.get(row.data_sha256),
  ]);
  if (!markdown || !data) return undefined;
  const text = new TextDecoder();
  return {
    title: row.title,
    markdown: text.decode(markdown),
    data: json.parse(text.decode(data)),
    checks: json.parse(row.checks),
  };
}

/** The stored copy when there is one, else computed now; the caller can't tell which. */
export async function readRendition(
  ctx: Ctx,
  blobs: BlobStore,
  v: RenderVersion,
): Promise<Rendition> {
  return (await storedRendition(ctx, blobs, v.id)) ?? computeRendition(blobs, v);
}
