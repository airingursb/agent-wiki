#!/usr/bin/env node
// Packs the `awiki` CLI for npm (#85). Run after `pnpm build`.
//
// The workspace packages `@awiki/core`, `@awiki/server` and `@awiki/reader`
// are not published: the `@awiki` scope on npm belongs to someone else. Their
// builds go inside the tarball under `lib/`, and every `@awiki/...` import in
// the built JavaScript is rewritten to a relative path, so nothing is ever
// looked up by that name. `lib/server` and `lib/reader` stay siblings, so the
// server still finds its migrations (`../../migrations`) and the reader build
// (`../../../reader/dist`) at the same relative paths as in the repo. Their
// third-party dependencies go into the `awiki` manifest and npm installs them
// as usual (bundleDependencies would not work: npm then expects the
// dependencies of bundled packages inside the tarball too, native ones
// included).
//
// Usage: node scripts/pack-cli.mjs [out-dir]   (default: .npm-pack)
// Prints the path of the tarball it wrote.

import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const out = resolve(root, process.argv[2] ?? ".npm-pack");
const stage = join(out, "awiki");
const read = (p) => JSON.parse(readFileSync(join(root, p), "utf8"));
const fail = (msg) => {
  process.stderr.write(`pack-cli: ${msg}\n`);
  process.exit(1);
};

const cli = read("packages/cli/package.json");
/** Workspace dir → what is copied and where it lands in the tarball. */
const parts = {
  cli: { manifest: cli, copy: ["dist"], to: "." },
  core: { manifest: read("packages/core/package.json"), copy: ["dist"], to: "lib/core" },
  server: {
    manifest: read("packages/server/package.json"),
    copy: ["dist", "migrations"],
    to: "lib/server",
  },
  reader: { manifest: read("packages/reader/package.json"), copy: ["dist"], to: "lib/reader" },
};

for (const [dir, { manifest, copy }] of Object.entries(parts)) {
  if (manifest.version !== cli.version) {
    fail(
      `packages/${dir} is at ${manifest.version}, cli at ${cli.version}; run scripts/set-version.mjs`,
    );
  }
  for (const c of copy) {
    if (!existsSync(join(root, "packages", dir, c)))
      fail(`packages/${dir}/${c} is missing; run pnpm build`);
  }
}

// Third-party runtime dependencies of everything that runs in Node. The
// reader ships only its built assets, so its dependencies are left out.
const dependencies = {};
for (const dir of ["cli", "core", "server"]) {
  for (const [name, range] of Object.entries(parts[dir].manifest.dependencies ?? {})) {
    if (name.startsWith("@awiki/")) continue;
    if (dependencies[name] && dependencies[name] !== range) {
      fail(`${name} is required as ${dependencies[name]} and ${range}; align the ranges`);
    }
    dependencies[name] = range;
  }
}

// `@awiki/<pkg>[/<subpath>]` → file in the stage, from each package's exports.
const targets = new Map();
for (const { manifest, to } of [parts.core, parts.server]) {
  for (const [sub, target] of Object.entries(manifest.exports ?? {})) {
    const file = typeof target === "string" ? target : target.default;
    targets.set(join(manifest.name, sub), join(stage, to, file));
  }
}
const SPECIFIER = /(["'])(@awiki\/[a-z]+(?:\/[a-z]+)*)\1/g;

/** Rewrites `@awiki/...` specifiers in one built file to relative paths. */
function rewrite(file) {
  const src = readFileSync(file, "utf8");
  const next = src.replace(SPECIFIER, (_, q, spec) => {
    const target = targets.get(spec);
    if (!target) fail(`${relative(stage, file)} imports ${spec}, which no package exports`);
    const rel = relative(dirname(file), target);
    return `${q}${rel.startsWith(".") ? rel : `./${rel}`}${q}`;
  });
  if (next !== src) writeFileSync(file, next);
}

/** Copies a build tree, leaving out declarations and source maps. */
function copyBuild(from, to) {
  cpSync(from, to, { recursive: true, filter: (p) => !/\.d\.ts$|\.map$/.test(p) });
}

function walk(dir, fn) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, fn);
    else fn(p);
  }
}

rmSync(out, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });
for (const [dir, { copy, to }] of Object.entries(parts)) {
  for (const c of copy) copyBuild(join(root, "packages", dir, c), join(stage, to, c));
}
// The agent guides `awiki setup skills` installs; plain files, no package.
if (!existsSync(join(root, "packages/skills/awiki-publish/SKILL.md")))
  fail("packages/skills is missing");
cpSync(join(root, "packages/skills"), join(stage, "lib/skills"), { recursive: true });
for (const { to } of [parts.cli, parts.core, parts.server]) {
  walk(join(stage, to, "dist"), (f) => f.endsWith(".js") && rewrite(f));
}
cpSync(join(root, "LICENSE"), join(stage, "LICENSE"));
cpSync(join(root, "packages/cli/README.md"), join(stage, "README.md"));

const pkg = {
  name: cli.name,
  version: cli.version,
  description: cli.description,
  keywords: ["agents", "wiki", "cli", "publishing", "review", "self-hosted"],
  type: "module",
  bin: cli.bin,
  files: ["dist", "lib"],
  engines: { node: ">=22" },
  license: cli.license,
  homepage: "https://github.com/airingursb/agent-wiki#readme",
  bugs: "https://github.com/airingursb/agent-wiki/issues",
  repository: cli.repository,
  dependencies: Object.fromEntries(
    Object.entries(dependencies).sort(([a], [b]) => a.localeCompare(b)),
  ),
};
writeFileSync(join(stage, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);

const packed = execFileSync("npm", ["pack", "--json", "--pack-destination", out], {
  cwd: stage,
  encoding: "utf8",
  stdio: ["ignore", "pipe", "inherit"],
});
const [{ filename }] = JSON.parse(packed);
process.stdout.write(`${join(out, filename)}\n`);
