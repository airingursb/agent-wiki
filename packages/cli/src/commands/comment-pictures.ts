/** `awiki comments --images <dir>` (§11.4, D48): what each comment on an element, image or slide is about. */
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { type Anchor, AwikiError, type ImageAnchor, isAwikiError, isId } from "@awiki/core";
import type { ApiClient } from "../client.js";
import type { Ctx } from "../context.js";
import { downloadAsset } from "./asset.js";

export interface Picture {
  /** Full path of the saved file. */
  file: string;
  /** `anchor`: just what the comment is about. `whole`: the whole image; the area is in the anchor. */
  part: "anchor" | "whole";
}

const POLL_MS = 1000;
/** Longer than the server's own limit for two tries. */
const MAX_POLLS = 120;

const hasPicture = (a: Anchor | undefined) =>
  a !== undefined && a.type !== "page" && a.type !== "text";

function imageOf(a: Anchor | undefined): ImageAnchor | null {
  const inner = a?.type === "slide" ? a.anchor : a;
  return inner?.type === "image" ? inner : null;
}

/** Thread id → its picture, or null when there is none to be had. Threads on text aren't in it. */
export async function savePictures(
  ctx: Ctx,
  client: ApiClient,
  threads: { id: string; anchor?: Anchor }[],
  to: string,
): Promise<Map<string, Picture | null>> {
  const wanted = threads.filter((t) => hasPicture(t.anchor));
  const out = new Map<string, Picture | null>(wanted.map((t) => [t.id, null]));
  const dir = resolve(ctx.io.cwd, to);
  await mkdir(dir, { recursive: true });

  let left = wanted;
  for (let i = 0; left.length > 0 && i <= MAX_POLLS; i++) {
    if (i > 0) await ctx.io.sleep(POLL_MS);
    const pending: typeof left = [];
    for (const t of left) {
      const state = await ask(client, t.id);
      if (state === "unsupported") {
        left = [];
        break;
      }
      if (state === "pending") pending.push(t);
      if (state !== "ready") continue;
      const res = await client.requestRaw("GET", `/comments/${t.id}/crop`);
      const file = join(dir, `${t.id}.png`);
      await writeFile(file, new Uint8Array(await res.arrayBuffer()));
      out.set(t.id, { file, part: "anchor" });
    }
    if (left.length > 0) left = pending;
  }

  for (const t of wanted) {
    const id = imageOf(t.anchor)?.src.replace(/^.*\/?assets\//, "");
    if (out.get(t.id) || !id || !isId("asset", id)) continue;
    try {
      const { data, ext } = await downloadAsset(client, id);
      const file = join(dir, `${t.id}${ext}`);
      await writeFile(file, data);
      out.set(t.id, { file, part: "whole" });
    } catch (err) {
      // Deleted since: the comment is still worth reading.
      if (!isAwikiError(err) || err.code !== "not_found") throw err;
    }
  }
  return out;
}

async function ask(
  client: ApiClient,
  id: string,
): Promise<"pending" | "ready" | "failed" | "unsupported"> {
  try {
    const res = await client.request<{ state: "pending" | "ready" | "failed" }>(
      "POST",
      `/comments/${id}/crop`,
    );
    return res.body.state;
  } catch (err) {
    if (!(err instanceof AwikiError)) throw err;
    // No Chromium there, or a server from before pictures.
    const chromium = (err.details as { dependency?: string }).dependency === "chromium";
    if (chromium || err.code === "not_found") return "unsupported";
    throw err;
  }
}
