/** The space quota (D18): assets and app files together (D44, D45). */
import { AwikiError } from "@awiki/core";
import type { ServerConfig } from "../config.js";
import type { SpacesTable } from "../db/schema.js";
import { appFileBytes } from "../store/app-files.js";
import { assetBytes } from "../store/assets.js";
import type { Ctx } from "../store/context.js";

export const SPACE_QUOTA = { personal: 1024 ** 3, team: 5 * 1024 ** 3 } as const;

export const mib = (bytes: number) => `${Math.round((bytes / 1024 ** 2) * 10) / 10} MiB`;

export const spaceQuota = (config: ServerConfig, space: Pick<SpacesTable, "kind">): number =>
  config.assetQuota?.[space.kind] ?? SPACE_QUOTA[space.kind];

export const spaceBytes = async (ctx: Ctx, spaceId: string): Promise<number> =>
  (await assetBytes(ctx, spaceId)) + (await appFileBytes(ctx, spaceId));

/**
 * One writer of files to a space at a time, so two can't both take the last of
 * its quota. SQLite transactions already queue.
 */
export async function lockSpace(tx: Ctx, spaceId: string): Promise<void> {
  if (tx.dialect !== "pg") return;
  await tx.q.selectFrom("spaces").select("id").where("id", "=", spaceId).forUpdate().execute();
}

export function overQuota(o: {
  space: Pick<SpacesTable, "name">;
  limit: number;
  used: number;
  size: number;
  what: string;
}): AwikiError {
  return new AwikiError(
    "payload_too_large",
    `${o.space.name} has ${mib(Math.max(0, o.limit - o.used))} left for files; ${o.what} ${mib(o.size)}.`,
    {
      hint: "Delete files that aren't used any more.",
      next: ["awiki asset ls", "awiki asset rm <ast_…>"],
      details: { reason: "quota", limit: o.limit, used: o.used, size: o.size },
    },
  );
}
