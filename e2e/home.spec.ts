/**
 * The home page in a real browser: sign in lands on `/`, which lists the pages
 * the viewer can read (from the API), filters them, opens one in the reader,
 * and signs out.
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

test("home lists, filters and opens pages, then signs out", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${app}/`);
  await expect(page).toHaveURL(/\/login\?next=%2F$/);
  await page.fill("input[name=handle]", "admin");
  await page.fill("input[name=password]", server.bootstrapPassword as string);
  await page.click("button[type=submit]");
  await expect(page).toHaveURL(`${app}/`);
  await expect(page.getByRole("heading", { name: "All pages" })).toBeVisible();
  await expect(page.getByText("No pages here yet.")).toBeVisible();

  for (const [content, title] of [
    ["<h1>Plan</h1>", "Launch plan"],
    ["# Notes\n\nSome notes.", "Weekly notes"],
  ]) {
    const res = await page.request.post(`${app}/api/v1/pages`, {
      headers: { Origin: app },
      data: { content, title, ...(title === "Weekly notes" ? { kind: "md" } : {}) },
    });
    expect(res.status()).toBe(201);
  }
  await page.reload();
  const rows = page.locator("tbody tr");
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText("Weekly notes"); // newest first
  if (process.env.AWIKI_E2E_SHOTS)
    await page.screenshot({ path: `${process.env.AWIKI_E2E_SHOTS}/home.png` });

  await page.getByRole("button", { name: "Markdown" }).click();
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("Weekly notes");
  await page.getByRole("button", { name: "All", exact: true }).click();
  await page.getByLabel("Search pages").fill("launch");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("Launch plan");

  await page.getByRole("link", { name: "Launch plan" }).click();
  await expect(page.frameLocator("iframe").locator("h1")).toHaveText("Plan");
  await page.goBack();

  await page.getByRole("button", { name: /^Account/ }).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/login/);
  await page.goto(`${app}/`);
  await expect(page).toHaveURL(/\/login\?next=%2F$/);
});
