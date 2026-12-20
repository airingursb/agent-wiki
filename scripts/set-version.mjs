#!/usr/bin/env node
// Sets the release version everywhere it is written down (#85):
// every workspace package.json and `VERSION` in packages/core/src/index.ts.
// Usage: node scripts/set-version.mjs 0.2.0
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const version = process.argv[2] ?? "";
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
  process.stderr.write("usage: node scripts/set-version.mjs <x.y.z>\n");
  process.exit(1);
}
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

for (const dir of ["cli", "core", "reader", "server"]) {
  const file = join(root, "packages", dir, "package.json");
  const text = readFileSync(file, "utf8");
  writeFileSync(file, text.replace(/^( {2}"version": )"[^"]*"/m, `$1"${version}"`));
}
const core = join(root, "packages/core/src/index.ts");
const src = readFileSync(core, "utf8");
const next = src.replace(
  /^export const VERSION = "[^"]*";/m,
  `export const VERSION = "${version}";`,
);
if (next === src && !src.includes(`VERSION = "${version}"`)) {
  process.stderr.write("set-version: VERSION not found in packages/core/src/index.ts\n");
  process.exit(1);
}
writeFileSync(core, next);
process.stdout.write(`${version}\n`);
