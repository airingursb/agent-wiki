/** `POST /blobs:check` and `PUT /blobs/:sha256`: files of web app pages (§14.4, D45). */
import { API_PREFIX, APP_FILE_MAX_BYTES, APP_MAX_FILES, AwikiError } from "@awiki/core";
import type { Hono } from "hono";
import { sha256Hex } from "../blobs/index.js";
import { requireScope } from "../http/auth.js";
import { field, jsonBody } from "../http/body.js";
import type { AppDeps, AppEnv } from "../http/env.js";
import { loadPage } from "../http/pages.js";
import { mib } from "../http/space-quota.js";
import { readUpload } from "../http/upload.js";
import { pendingBytes, recordUpload, usableFiles } from "../store/app-files.js";
import { recordBlob } from "../store/blobs.js";
import { readCtx, transaction } from "../store/tx.js";

/** Files waiting for a publish, per person. */
export const MAX_PENDING_BYTES = 1024 ** 3;

const SHA256 = /^[0-9a-f]{64}$/;

function invalid(name: string, message: string, reason: string): AwikiError {
  return new AwikiError("invalid_argument", message, { details: { field: name, reason } });
}

export function blobRoutes(app: Hono<AppEnv>, deps: AppDeps): void {
  const P = API_PREFIX;

  app.post(`${P}/blobs:check`, async (c) => {
    const auth = requireScope(c, "write");
    const body = await jsonBody(c);
    const asked = field.stringArray(body, "sha256", { max: APP_MAX_FILES }) as string[];
    if (asked.length === 0 || asked.some((s) => !SHA256.test(s)))
      throw invalid("sha256", "`sha256` must be 1–5000 lower-case sha256 hashes.", "pattern");
    const ctx = readCtx(deps.db, deps.clock);
    const pageRef = field.string(body, "page", { max: 100, optional: true });
    const page = pageRef ? (await loadPage(ctx, auth.actor, pageRef, "edit")).page : null;
    const hashes = [...new Set(asked)];
    const have = await usableFiles(ctx, { userId: auth.user.id, pageId: page?.id ?? null }, hashes);
    return c.json({ missing: hashes.filter((s) => !have.has(s)) });
  });

  app.put(`${P}/blobs/:sha256`, async (c) => {
    const auth = requireScope(c, "write");
    const sha256 = c.req.param("sha256");
    if (!SHA256.test(sha256))
      throw invalid("sha256", "The path must end in a lower-case sha256.", "pattern");
    const bytes = await readUpload(c, APP_FILE_MAX_BYTES);
    if (sha256Hex(bytes) !== sha256) {
      throw new AwikiError("invalid_argument", "The file doesn't match the hash in the path.", {
        hint: "It may have changed while it was being sent; publish again.",
        details: { field: "body", reason: "hash_mismatch" },
      });
    }
    await deps.blobs.put(bytes);
    await transaction(
      deps.db,
      async (tx) => {
        const own = { userId: auth.user.id, pageId: null };
        const again = (await usableFiles(tx, own, [sha256])).has(sha256);
        const used = await pendingBytes(tx, auth.user.id);
        if (!again && used + bytes.length > MAX_PENDING_BYTES) {
          throw new AwikiError(
            "payload_too_large",
            `${mib(used)} of files are already waiting to be published; the limit is ${mib(MAX_PENDING_BYTES)}.`,
            {
              hint: "Publish them, or wait until they expire after 7 days.",
              details: { reason: "pending", limit: MAX_PENDING_BYTES, used, size: bytes.length },
            },
          );
        }
        await recordBlob(tx, sha256, bytes.length);
        await recordUpload(tx, auth.user.id, sha256);
      },
      deps.clock,
    );
    return c.body(null, 204);
  });
}
