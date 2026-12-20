/**
 * The share menu (design §8.2) in a real browser: the owner switches a page to
 * public from the reader, an anonymous browser can then open it, and private
 * again shuts it out. The change goes through the same API as `awiki share`.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  loadStartConfig,
  type RunningServer,
  startServer,
} from "../packages/server/dist/start/index.js";

async function freePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", ok));
  const { port } = srv.address() as { port: number };
  await new Promise<void>((ok) => srv.close(() => ok()));
  return port;
}

let server: RunningServer;
let dataDir: string;
let app: string;

test.beforeAll(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "awiki-e2e-"));
  const [port, contentPort] = [await freePort(), await freePort()];
  const { config } = loadStartConfig({
    flags: {
      data: dataDir,
      publicUrl: `http://localhost:${port}`,
      contentUrl: `http://127.0.0.1:${contentPort}`,
      bootstrapAdmin: "admin",
    },
    env: {},
    cwd: "/",
  });
  server = await startServer(config, {});
  app = config.publicUrl;
});

test.afterAll(async () => {
  await server?.close();
  await rm(dataDir, { recursive: true, force: true });
});

test("the owner makes a page public and private again from the reader", async ({
  page,
  browser,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${app}/login`);
  await page.fill("input[name=handle]", "admin");
  await page.fill("input[name=password]", server.bootstrapPassword as string);
  await page.click("button[type=submit]");
  await expect(page).toHaveURL(`${app}/`);
  const res = await page.request.post(`${app}/api/v1/pages`, {
    headers: { Origin: app },
    data: { content: "<h1>Plan</h1><p>Details.</p>", title: "Launch plan" },
  });
  expect(res.status()).toBe(201);
  const pageId = ((await res.json()) as { page: { id: string } }).page.id;

  const anon = await browser.newContext();
  const visitor = await anon.newPage();
  await visitor.goto(`${app}/p/${pageId}`);
  await expect(visitor).toHaveURL(/\/login\?next=/);

  await page.goto(`${app}/p/${pageId}`);
  const badge = page.getByRole("button", { name: "Private" });
  await badge.click();
  const menu = page.getByRole("dialog", { name: "Share" });
  await expect(menu).toBeVisible();
  await expect(menu.getByLabel("Private", { exact: true })).toBeFocused();
  await menu.getByLabel("Anyone with the link", { exact: true }).check();
  await expect(page.getByRole("button", { name: "Public" })).toBeVisible();
  await expect(menu).toContainText(`awiki share ${pageId} --visibility public`);

  await menu.getByLabel("Add a person by handle").fill("@nobody");
  await menu.getByRole("button", { name: "Add" }).click();
  await expect(menu.getByRole("alert")).toHaveText("No user @nobody.");
  if (process.env.AWIKI_E2E_SHOTS)
    await page.screenshot({ path: `${process.env.AWIKI_E2E_SHOTS}/share-public.png` });

  await visitor.goto(`${app}/p/${pageId}`);
  await expect(visitor).toHaveURL(`${app}/p/${pageId}`);
  await expect(visitor.frameLocator("iframe").locator("h1")).toHaveText("Plan");
  // Anonymous readers get a plain badge, not the menu.
  await expect(visitor.locator(".awiki-visibility")).toHaveText("Public");
  await expect(visitor.getByRole("button", { name: "Public" })).toHaveCount(0);

  await menu.getByLabel("Private", { exact: true }).check();
  await expect(page.getByRole("button", { name: "Private" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(page.getByRole("button", { name: "Private" })).toBeFocused();

  await visitor.goto(`${app}/p/${pageId}`);
  await expect(visitor).toHaveURL(/\/login\?next=/);
  await anon.close();
});
