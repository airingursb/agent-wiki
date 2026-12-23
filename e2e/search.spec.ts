/**
 * Search on the home page (§13.3) in a real browser: "/" focuses the box, a
 * two-character Chinese query finds a page by its text, and the result opens it.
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

test("finds a page by two characters in its text", async ({ page }) => {
  await page.goto(`${app}/login`);
  await page.getByLabel("Handle").fill("admin");
  await page.getByLabel("Password").fill(server.bootstrapPassword as string);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(`${app}/`);
  for (const [title, content] of [
    ["Q4 review", "<h1>Q4</h1><h2>接口</h2><p>订单接口延迟下降了三成。</p>"],
    ["Other", "<p>没有关系</p>"],
  ]) {
    const res = await page.request.post(`${app}/api/v1/pages`, {
      headers: { Origin: app },
      data: { content, title },
    });
    expect(res.status()).toBe(201);
  }
  await page.reload();
  await expect(page.locator("table.pages tbody tr")).toHaveCount(2);
  await page.keyboard.press("/");
  await expect(page.getByLabel("Search pages")).toBeFocused();
  await page.keyboard.type("延迟");
  const hits = page.getByRole("region", { name: "In page text" }).getByRole("listitem");
  await expect(hits).toHaveCount(1);
  await expect(hits.locator("mark")).toHaveText("延迟");
  await expect(hits).toContainText("Q4 › 接口");
  await expect(page.locator("table.pages")).toHaveCount(0);
  await hits.getByRole("link", { name: "Q4 review" }).click();
  await expect(page).toHaveURL(/\/p\/pg_/);
});
