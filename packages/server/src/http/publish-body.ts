/** Validation of `CreatePageRequest` / `PublishVersionRequest` (api/openapi.yaml). */
import {
  type AppManifestInput,
  AwikiError,
  isId,
  NAME_PATTERN,
  parseAppManifest,
  parsePageLinks,
} from "@awiki/core";
import type { CreateInput, Kind, PublishInput, UpdateInput, Writer } from "../publish.js";
import type { Auth } from "./env.js";

const VISIBILITIES = ["private", "password", "internal", "public"] as const;
type Visibility = (typeof VISIBILITIES)[number];

function bad(field: string, message: string, reason = "invalid"): AwikiError {
  return new AwikiError("invalid_argument", message, { details: { field, reason } });
}

function str(v: unknown, field: string, max: number, min = 0): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string" || v.length < min || v.length > max) {
    throw bad(field, `\`${field}\` must be a string of ${min}–${max} characters.`);
  }
  return v;
}

/** Keeps the client-supplied provenance fields of §7.6, validated; drops the rest. */
export function parseProvenance(v: unknown): Record<string, unknown> {
  if (v === undefined || v === null) return {};
  if (typeof v !== "object" || Array.isArray(v))
    throw bad("provenance", "`provenance` must be an object.");
  const p = v as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, max] of [
    ["client", 200],
    ["host", 200],
    ["cwd", 1024],
    ["source", 1024],
  ] as const) {
    const s = str(p[k], `provenance.${k}`, max);
    if (s !== undefined) out[k] = s;
  }
  if (p.git !== undefined && p.git !== null) {
    if (typeof p.git !== "object" || Array.isArray(p.git))
      throw bad("provenance.git", "`provenance.git` must be an object.");
    const g = p.git as Record<string, unknown>;
    const git: Record<string, unknown> = {};
    const remote = str(g.remote, "provenance.git.remote", 1024);
    if (remote !== undefined) git.remote = remote;
    if (g.commit !== undefined) {
      if (typeof g.commit !== "string" || !/^[0-9a-f]{7,64}$/.test(g.commit)) {
        throw bad(
          "provenance.git.commit",
          "`provenance.git.commit` must be 7–64 lower-case hex characters.",
        );
      }
      git.commit = g.commit;
    }
    if (g.dirty !== undefined) {
      if (typeof g.dirty !== "boolean")
        throw bad("provenance.git.dirty", "`provenance.git.dirty` must be a boolean.");
      git.dirty = g.dirty;
    }
    out.git = git;
  }
  if (p.agent !== undefined && p.agent !== null) {
    if (typeof p.agent !== "object" || Array.isArray(p.agent))
      throw bad("provenance.agent", "`provenance.agent` must be an object.");
    const a = p.agent as Record<string, unknown>;
    const agent: Record<string, unknown> = {};
    const name = str(a.name, "provenance.agent.name", 100);
    const session = str(a.session, "provenance.agent.session", 200);
    if (name !== undefined) agent.name = name;
    if (session !== undefined) agent.session = session;
    out.agent = agent;
  }
  return out;
}

function parseKind(v: unknown): Kind | undefined {
  if (v === undefined || v === null) return undefined;
  if (v !== "html" && v !== "md" && v !== "slides" && v !== "app")
    throw bad("kind", "`kind` must be html, md, slides or app.");
  return v;
}

export function parseVisibility(v: unknown): Visibility | undefined {
  if (v === undefined || v === null) return undefined;
  if (!VISIBILITIES.includes(v as Visibility))
    throw bad("visibility", "`visibility` must be private, password, internal or public.");
  return v as Visibility;
}

export function parseSlug(v: unknown, field = "slug"): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string" || !NAME_PATTERN.test(v)) {
    throw bad(
      field,
      `\`${field}\` must be 1–64 lower-case letters, digits and inner hyphens.`,
      "pattern",
    );
  }
  return v;
}

export function parsePassword(v: unknown): string | undefined {
  return str(v, "password", 1024, 8);
}

/** A manifest is turned into `content` and `app` by `appBody`, which needs the database. */
export type WithManifest<T> = T & { manifest?: AppManifestInput };

function publishFields(b: Record<string, unknown>): WithManifest<PublishInput> {
  const kind = parseKind(b.kind);
  const manifest =
    b.manifest === undefined || b.manifest === null ? undefined : parseAppManifest(b.manifest);
  if (manifest) {
    if (b.content !== undefined && b.content !== null)
      throw bad("content", "Send `content` or `manifest`, not both.", "conflict");
    if (kind !== undefined && kind !== "app")
      throw bad("kind", "A `manifest` makes a page of kind app.");
  } else if (kind === "app") {
    throw bad("manifest", "A web app page needs a `manifest` of its files.", "missing");
  } else if (typeof b.content !== "string") {
    throw bad("content", "`content` (the page body) is required.", "missing");
  }
  const out: WithManifest<PublishInput> = {
    content: manifest ? "" : (b.content as string),
    provenance: parseProvenance(b.provenance),
  };
  if (manifest) out.manifest = manifest;
  const title = str(b.title, "title", 500, 1);
  const note = str(b.note, "note", 200);
  if (kind !== undefined) out.kind = kind;
  if (title !== undefined) out.title = title;
  if (note !== undefined) out.note = note;
  return out;
}

export function parseCreate(
  b: Record<string, unknown>,
): WithManifest<Omit<CreateInput, "space"> & { spaceName?: string; folderId?: string }> {
  const out: WithManifest<Omit<CreateInput, "space"> & { spaceName?: string; folderId?: string }> =
    publishFields(b);
  const space = parseSlug(b.space, "space");
  const slug = parseSlug(b.slug);
  const visibility = parseVisibility(b.visibility);
  const password = parsePassword(b.password);
  if (space !== undefined) out.spaceName = space;
  if (slug !== undefined) out.slug = slug;
  if (visibility !== undefined) out.visibility = visibility;
  if (password !== undefined) out.password = password;
  if (b.links !== undefined && b.links !== null) out.links = parsePageLinks(b.links);
  if (b.folder !== undefined && b.folder !== null) {
    if (typeof b.folder !== "string" || !isId("folder", b.folder)) {
      throw bad("folder", "`folder` must be a folder id (fd_…).", "pattern");
    }
    out.folderId = b.folder;
  }
  return out;
}

export function parseUpdate(b: Record<string, unknown>): WithManifest<UpdateInput> {
  const fields = publishFields(b);
  if (b.force !== undefined && typeof b.force !== "boolean")
    throw bad("force", "`force` must be a boolean.");
  const out: WithManifest<UpdateInput> = { ...fields, force: b.force === true };
  if (b.base_version !== undefined && b.base_version !== null) {
    if (typeof b.base_version !== "string" || !isId("version", b.base_version)) {
      throw bad("base_version", "`base_version` must be a version id (v_…).", "pattern");
    }
    out.baseVersion = b.base_version;
  }
  const visibility = parseVisibility(b.visibility);
  if (visibility !== undefined) out.visibility = visibility;
  return out;
}

/** Who is writing, for provenance (§7.6): `via` from how they authenticated. */
export function writerOf(
  auth: Auth & { user: NonNullable<Auth["user"]> },
  provenance: Record<string, unknown>,
): Writer {
  const actor = auth.actor;
  if (actor.kind !== "user") throw new Error("writerOf needs a signed-in actor");
  const client = typeof provenance.client === "string" ? provenance.client : "";
  const via = !auth.token
    ? "web"
    : client.startsWith("awiki-mcp")
      ? "mcp"
      : client.startsWith("awiki/")
        ? "cli"
        : "api";
  return { actor, tokenId: auth.token?.id ?? null, via };
}
