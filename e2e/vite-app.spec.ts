/**
 * v0.4 acceptance item 1 (§20.4): a Vite build is published with the CLI, only
 * its changed files are uploaded the second time, and it runs in the sandbox
 * without getting at the wiki's cookies.
 */
import { execFile } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import {
  loadStartConfig,
  type RunningServer,
  startServer,
} from "../packages/server/dist/start/index.js";

const run = promisify(execFile);
const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const VITE = at("../packages/reader/node_modules/vite/bin/vite.js");
const CLI = at("../packages/cli/dist/bin.js");

async function freePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", ok));
  const { port } = srv.address() as { port: number };
  await new Promise<void>((ok) => srv.close(() => ok()));
  return port;
}

let server: RunningServer;
let dir: string;
let app: string;

test.beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "awiki-e2e-"));
  const [port, contentPort] = [await freePort(), await freePort()];
  const { config } = loadStartConfig({
    flags: {
      data: join(dir, "data"),
      publicUrl: `http://localhost:${port}`,
      contentUrl: `http://127.0.0.1:${contentPort}`,
      bootstrapAdmin: "admin",
    },
    env: {},
    cwd: "/",
  });
  server = await startServer(config, {});
  app = config.publicUrl;
  await cp(at("./fixtures/vite-app"), join(dir, "app"), { recursive: true });
});

test.afterAll(async () => {
  await server?.close();
  await rm(dir, { recursive: true, force: true });
});

test("a Vite app publishes and runs contained (v0.4 item 1)", async ({ page, context }) => {
  await page.goto(`${app}/login`);
  await page.getByLabel("Handle").fill("admin");
  await page.getByLabel("Password").fill(server.bootstrapPassword as string);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(`${app}/`);
  const made = await page.request.post(`${app}/api/v1/tokens`, {
    headers: { Origin: app },
    data: { name: "e2e" },
  });
  const { secret } = (await made.json()) as { secret: string };

  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    XDG_CONFIG_HOME: join(dir, "config"),
    XDG_STATE_HOME: join(dir, "state"),
    AWIKI_URL: app,
    AWIKI_TOKEN: secret,
  };
  const build = (base: string) =>
    run(process.execPath, [VITE, "build", join(dir, "app"), `--base=${base}`], { cwd: dir });
  const publish = async () => {
    const args = [CLI, "publish", "app/dist", "--app", "--json"];
    return JSON.parse((await run(process.execPath, args, { cwd: dir, env })).stdout);
  };

  await build("./");
  const first = await publish();
  expect(first).toMatchObject({ page: { kind: "app" }, version: { number: 1 }, warnings: [] });
  expect(first.app.files).toBeGreaterThanOrEqual(6);
  expect(first.app.uploaded).toBe(first.app.files);

  const main = join(dir, "app/src/main.js");
  await writeFile(main, (await readFile(main, "utf8")).replace("3 nodes", "5 nodes"));
  await build("./");
  const second = await publish();
  expect(second.version.number).toBe(2);
  // The page and the one script it names; styles, image and the other chunk are the same.
  expect(second.app.uploaded).toBe(2);
  expect((await publish()).unchanged).toBe(true);

  const session = (await context.cookies(app)).find((c) => c.name === "awiki_session");
  expect(session).toBeDefined();
  /** The app works, and every probe it made was stopped. */
  const check = async () => {
    await page.goto(`${app}/p/${first.page.id}`);
    const frame = page.frameLocator("iframe");
    await expect(frame.locator("#count")).toHaveText("5 nodes");
    await expect(frame.locator("#count")).toHaveCSS("color", "rgb(1, 2, 3)");
    await frame.getByRole("button", { name: "Add a node" }).click();
    await expect(frame.locator("#count")).toHaveText("5 nodes + 1");
    for (const id of ["cookie", "storage", "parent", "api"])
      await expect(frame.locator(`#${id}`)).toHaveText(/^blocked: /);
    await expect(frame.locator("body")).not.toContainText("LEAK");
    return frame;
  };
  const frame = await check();
  await expect
    .poll(() => frame.locator("#logo").evaluate((el) => (el as HTMLImageElement).naturalWidth))
    .toBe(24);
  await expect(frame.locator("#late")).toHaveText("loaded late");
  await expect(frame.locator("#late")).toHaveCSS("color", "rgb(4, 5, 6)");

  // Built for the root of a site: the entry still works, and the CLI says what may not.
  await build("/");
  const rooted = await publish();
  expect(rooted.warnings[0]).toContain("--base=./");
  await check();
});
