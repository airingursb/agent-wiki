/**
 * Trash in a real browser (D34): move a page to the trash from home, undo,
 * move it again, find it in Trash with its purge date, and restore it.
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

const shot = async (page: import("@playwright/test").Page, name: string) => {
  if (process.env.AWIKI_E2E_SHOTS)
    await page.screenshot({ path: `${process.env.AWIKI_E2E_SHOTS}/${name}.png` });
};

test("moves a page to the trash, undoes, and restores it from Trash", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${app}/login`);
  await page.getByLabel("Handle").fill("admin");
  await page.getByLabel("Password").fill(server.bootstrapPassword as string);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(`${app}/`);
  for (const title of ["Launch plan", "Old notes"]) {
    const res = await page.request.post(`${app}/api/v1/pages`, {
      headers: { Origin: app },
      data: { content: `<h1>${title}</h1>`, title },
    });
    expect(res.status()).toBe(201);
  }
  await page.reload();
  const rows = page.locator("table.pages tbody tr");
  await expect(rows).toHaveCount(2);

  await page.getByRole("button", { name: "Move Old notes to the trash" }).click();
  await expect(rows).toHaveCount(1);
  await expect(page.getByRole("status")).toContainText("Moved “Old notes” to the trash.");
  await shot(page, "trash-moved");
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(page.getByRole("status")).toHaveText("Restored “Old notes”.");
  await expect(rows).toHaveCount(2);

  await page.getByRole("button", { name: "Move Old notes to the trash" }).click();
  await expect(rows).toHaveCount(1);
  await page
    .getByRole("navigation", { name: "Library" })
    .getByRole("button", { name: "Trash" })
    .click();
  await expect(page.getByRole("heading", { name: "Trash", level: 1 })).toBeVisible();
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("Old notes");
  await expect(rows.first()).toContainText("in 30 days");
  await expect(page.locator(".hint code")).toHaveText("awiki list --trash");
  await shot(page, "trash-view");

  await page.getByRole("button", { name: "Restore Old notes" }).click();
  await expect(page.getByText("Trash is empty.")).toBeVisible();
  await page.getByRole("button", { name: "All pages" }).click();
  await expect(rows).toHaveCount(2);

  const shared = await page.request.get(`${app}/api/v1/pages?shared=true`);
  expect(((await shared.json()) as { items: unknown[] }).items).toEqual([]);
});
