/**
 * The rendition of a version (§13.1), as the read routes see it: the stored
 * copy when the render job has made one for this renderer, otherwise computed
 * from the body on the spot (D42). Both give the same result, because
 * rendering is a pure function of the body, kind and renderer.
 */
import { AwikiError, RENDITION_REVISION, type Rendition, renderPage, VERSION } from "@awiki/core";
import type { BlobStore } from "./blobs/index.js";
import type { VersionsTable } from "./db/schema.js";
import { diagrams, PELE_VERSION } from "./diagrams/index.js";
import type { Ctx } from "./store/context.js";
import { json } from "./store/context.js";
import { getRenditionRow } from "./store/renditions.js";

/**
 * Stored with each rendition; a stored copy from another renderer is not used.
 * Carries RENDITION_REVISION because the package version is not bumped when
 * the rendering code changes, and Pele's version because it decides which
 * diagrams get an `invalid_diagram` check.
 */
export const RENDERER = `core@${VERSION}+r${RENDITION_REVISION}+pele@${PELE_VERSION}`;

type RenderVersion = Pick<VersionsTable, "id" | "kind" | "body_sha256">;

export type RenditionLog = (message: string) => void;

const defaultLog: RenditionLog = (m) => console.error(m);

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
  const body = new TextDecoder().decode(bytes);
  const r = renderPage(v.kind, body);
  if (v.kind === "html" || v.kind === "slides") r.checks.push(...(await diagrams.checks(body)));
  return r;
}

/**
 * The stored rendition of a version, or undefined when there is none usable:
 * no row, a row from another renderer, or blobs that are missing or can't be
 * read (a corrupt blob, a storage error, data that is not JSON). The last
 * case is logged, without the page or its text; the caller computes instead.
 */
export async function storedRendition(
  ctx: Ctx,
  blobs: BlobStore,
  versionId: string,
  log: RenditionLog = defaultLog,
  /** Apps: another renderer's copy is better than none, and can't be made again on the spot. */
  anyRenderer = false,
): Promise<Rendition | undefined> {
  const row = await getRenditionRow(ctx, versionId);
  if (!row || (row.renderer !== RENDERER && !anyRenderer)) return undefined;
  try {
    const [markdown, data] = await Promise.all([
      blobs.get(row.markdown_sha256),
      blobs.get(row.data_sha256),
    ]);
    if (!markdown || !data) {
      log("renditions: a stored rendition has a missing blob; computing it instead");
      return undefined;
    }
    const text = new TextDecoder();
    return {
      title: row.title,
      markdown: text.decode(markdown),
      data: json.parse(text.decode(data)),
      checks: json.parse(row.checks),
    };
  } catch (err) {
    // Only the error's class: a JSON.parse message quotes the text it choked on.
    const kind = err instanceof Error ? err.name : typeof err;
    log(`renditions: a stored rendition could not be read (${kind}); computing it instead`);
    return undefined;
  }
}

/** The stored copy when there is one, else computed now; the caller can't tell which. */
export async function readRendition(
  ctx: Ctx,
  blobs: BlobStore,
  v: RenderVersion,
  log: RenditionLog = defaultLog,
): Promise<Rendition> {
  return (
    (await storedRendition(ctx, blobs, v.id, log, v.kind === "app")) ?? computeRendition(blobs, v)
  );
}
