/**
 * Folders on the home page in a real browser (D31): create one from the
 * sidebar, publish into it, file another page from the row menu, rename the
 * folder, then delete it and see the pages survive.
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

test("folders: create, file pages, rename, delete", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${app}/`);
  await page.fill("input[name=handle]", "admin");
  await page.fill("input[name=password]", server.bootstrapPassword as string);
  await page.click("button[type=submit]");
  await expect(page.getByRole("heading", { name: "All pages" })).toBeVisible();

  await page.getByRole("button", { name: "New folder in admin" }).click();
  await page.getByLabel("New folder in admin").fill("Reports");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "Reports", level: 1 })).toBeVisible();
  await expect(page.getByText("No pages here yet.")).toBeVisible();

  const folders = await page.request.get(`${app}/api/v1/spaces/admin/folders`);
  const reports = (await folders.json()).items[0] as { id: string };
  for (const [title, extra] of [
    ["Q4 summary", { folder: reports.id }],
    ["Loose notes", {}],
  ] as const) {
    const res = await page.request.post(`${app}/api/v1/pages`, {
      headers: { Origin: app },
      data: { content: `<h1>${title}</h1>`, title, ...extra },
    });
    expect(res.status()).toBe(201);
  }
  await page.reload();
  await page.locator(".folder-open", { hasText: "Reports" }).click();
  const rows = page.locator("tbody tr");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("Q4 summary");

  await page.getByRole("button", { name: "All pages" }).click();
  await page.getByRole("button", { name: "Folders for Loose notes" }).click();
  await page.getByRole("menuitem", { name: "admin / Reports" }).click();
  await expect(page.getByText("Added to Reports.")).toBeVisible();

  await page.locator(".folder-open", { hasText: "Reports" }).click();
  await expect(rows).toHaveCount(2);
  if (process.env.AWIKI_E2E_SHOTS)
    await page.screenshot({ path: `${process.env.AWIKI_E2E_SHOTS}/folders.png` });

  await page.getByRole("button", { name: "Rename" }).click();
  const name = page.getByLabel("Folder name");
  await name.fill("Archive");
  await name.press("Enter");
  await expect(page.getByRole("heading", { name: "Archive", level: 1 })).toBeVisible();
  await expect(page.locator(".folder-open", { hasText: "Archive" })).toBeVisible();

  await page.getByRole("button", { name: "Delete" }).click();
  await page.locator(".confirm .danger").click();
  await expect(page.getByRole("heading", { name: "admin", level: 1 })).toBeVisible();
  await expect(page.locator(".folder-open")).toHaveCount(0);
  await expect(rows).toHaveCount(2); // the pages stayed
});
