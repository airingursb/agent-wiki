/**
 * Runs the server without the CLI (`pnpm dev`, `node dist/main.js`). Settings
 * come from env and `AWIKI_CONFIG` (§18.2); `awiki server` adds flags.
 */
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadStartConfig } from "./start/config.js";
import { startServer } from "./start/server.js";

const configFile = process.env.AWIKI_CONFIG;
// `--dev` (`pnpm dev`): a throwaway data directory and an `admin` account.
const dev = process.argv.includes("--dev");
const devFlags = dev
  ? {
      data: mkdtempSync(join(tmpdir(), "awiki-dev-")),
      bootstrapAdmin: process.env.AWIKI_BOOTSTRAP_ADMIN ?? "admin",
    }
  : {};
const { config, warnings } = loadStartConfig({
  flags: devFlags,
  env: process.env,
  ...(configFile ? { file: readFileSync(configFile, "utf8") } : {}),
  cwd: process.cwd(),
});
const server = await startServer(config);
for (const w of [...warnings, ...server.warnings]) console.warn(`warning: ${w}`);
if (server.bootstrapPassword) {
  console.log(
    `Created admin ${config.bootstrapAdmin}. One-time password: ${server.bootstrapPassword}`,
  );
}
console.log(
  `awiki server: app ${config.publicUrl} (listening ${server.appAddress}), content ${config.contentUrl} (listening ${server.contentAddress})`,
);
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void server.close().then(() => process.exit(0));
  });
}
