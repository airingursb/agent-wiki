import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { openSqlite } from "../src/db/connect.js";
import { createApp } from "../src/index.js";

const FIXTURE = new URL("./fixtures/write-routes-cli.txt", import.meta.url);

describe("CLI parity (hard rule 1)", () => {
  it("lists every write route with its awiki command", async () => {
    const db = await openSqlite(":memory:");
    try {
      const app = createApp({
        db,
        blobs: {} as never,
        config: { publicUrl: "http://app.test", contentUrl: "http://content.test" },
      });
      const registered = new Set(
        app.routes
          .filter((r) => !["GET", "HEAD", "OPTIONS", "ALL"].includes(r.method))
          .map((r) => `${r.method} ${r.path}`),
      );
      const listed = new Map<string, string>();
      for (const line of readFileSync(FIXTURE, "utf8").split("\n")) {
        if (line.trim() === "" || line.startsWith("#")) continue;
        const [route, command] = line.split(" -> ");
        expect(command, `no command for ${route}`).toMatch(/^awiki /);
        listed.set((route ?? "").trim(), command ?? "");
      }
      expect(
        [...registered].filter((r) => !listed.has(r)),
        "write routes missing from the fixture",
      ).toEqual([]);
      expect(
        [...listed.keys()].filter((r) => !registered.has(r)),
        "fixture lists routes the app lacks",
      ).toEqual([]);
    } finally {
      await db.close();
    }
  });
});
