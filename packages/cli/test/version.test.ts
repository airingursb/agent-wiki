import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { VERSION } from "@awiki/core";
import { describe, expect, it } from "vitest";

/**
 * The release version is written in five places (#85); `awiki --version`
 * reports core's VERSION and npm publishes the cli package.json. Bump them
 * together with `node scripts/set-version.mjs <x.y.z>`.
 */
const PACKAGES = join(dirname(fileURLToPath(import.meta.url)), "../..");

describe("release version", () => {
  it.each(["cli", "core", "reader", "server"])(
    "packages/%s/package.json matches core VERSION",
    (dir) => {
      const manifest = JSON.parse(readFileSync(join(PACKAGES, dir, "package.json"), "utf8")) as {
        version: string;
      };
      expect(manifest.version).toBe(VERSION);
    },
  );
});
