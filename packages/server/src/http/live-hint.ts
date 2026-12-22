/**
 * `found_in_live` for comment threads (§11.3, D17): whether each anchor is
 * still in the live version, judged from its stored body. Nothing is saved.
 */
import {
  type Anchor,
  hintAnchor,
  type PageText,
  pageText,
  parseAnchor,
  searchBudget,
} from "@awiki/core";
import type { BlobStore } from "../blobs/index.js";
import type { CommentsTable, PagesTable } from "../db/schema.js";
import type { Ctx } from "../store/context.js";
import { getVersion } from "../store/versions.js";

/** Characters of page source whose parsed text is kept, least recently used out first. */
const CACHE_CHARS = 8_000_000;

export class LiveHints {
  private readonly cache = new Map<string, { page: PageText | null; size: number }>();
  private size = 0;

  constructor(private readonly blobs: BlobStore) {}

  private async textOf(ctx: Ctx, page: PagesTable): Promise<PageText | null> {
    const live = page.live_version_id ? await getVersion(ctx, page.live_version_id) : undefined;
    if (!live) return null;
    // Bodies are immutable, so an entry never goes stale.
    const key = `${live.kind}:${live.body_sha256}`;
    const hit = this.cache.get(key);
    if (hit) {
      this.cache.delete(key);
      this.cache.set(key, hit);
      return hit.page;
    }
    const bytes = await this.blobs.get(live.body_sha256);
    if (!bytes) return null;
    const body = new TextDecoder().decode(bytes);
    const parsed = pageText(live.kind, body);
    if (body.length <= CACHE_CHARS && !this.cache.has(key)) {
      this.cache.set(key, { page: parsed, size: body.length });
      this.size += body.length;
      for (const [old, entry] of this.cache) {
        if (this.size <= CACHE_CHARS) break;
        this.cache.delete(old);
        this.size -= entry.size;
      }
    }
    return parsed;
  }

  /** Thread id → still in the live version; null when the source can't tell. */
  async forThreads(
    ctx: Ctx,
    page: PagesTable,
    roots: CommentsTable[],
  ): Promise<Map<string, boolean | null>> {
    const out = new Map<string, boolean | null>();
    const anchors = roots.map((r): [string, Anchor | null] => {
      try {
        return [r.id, parseAnchor(JSON.parse(r.anchor ?? '{"type":"page"}'))];
      } catch {
        return [r.id, null];
      }
    });
    const needsText = anchors.some(([, a]) => a && a.type !== "page");
    const text = needsText ? await this.textOf(ctx, page) : null;
    const budget = searchBudget();
    for (const [id, a] of anchors) out.set(id, a ? hintAnchor(text, a, budget).found : null);
    return out;
  }
}
