/**
 * The notification bell (§15.4, D40) in a real browser: a comment by someone
 * else shows a count; opening the list clears it, and the entry opens the page
 * at the thread, with the quoted text in view.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { createUser, hashPassword, transaction } from "../packages/server/dist/index.js";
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

const PASSWORD = "correct horse battery";

test("a comment rings the bell, and the entry opens its thread", async ({ page, browser }) => {
  const passwordHash = await hashPassword(PASSWORD);
  await transaction(server.db, (ctx) =>
    createUser(ctx, { handle: "bob", displayName: "Bob", passwordHash }),
  );
  await page.goto(`${app}/login`);
  await page.getByLabel("Handle").fill("admin");
  await page.getByLabel("Password").fill(server.bootstrapPassword as string);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(`${app}/`);
  const filler = "<p>Filler.</p>".repeat(80);
  const made = await page.request.post(`${app}/api/v1/pages`, {
    headers: { Origin: app },
    data: {
      title: "Plan",
      visibility: "internal",
      content: `<h1>Plan</h1>${filler}<p id="target">The p99 is 82 ms.</p>${filler}`,
    },
  });
  const pageId = ((await made.json()) as { page: { id: string } }).page.id;

  const bob = await browser.newContext();
  await bob.request.post(`${app}/api/v1/auth/login`, {
    headers: { Origin: app },
    data: { handle: "bob", password: PASSWORD },
  });
  const said = await bob.request.post(`${app}/api/v1/pages/${pageId}/comments`, {
    headers: { Origin: app },
    data: { body: "Which board?", anchor: { type: "text", quote: { exact: "82 ms" } } },
  });
  expect(said.status()).toBe(201);

  await page.reload();
  await page.getByRole("button", { name: "Notifications, 1 unread" }).click();
  const entry = page.getByRole("region", { name: "Notifications" }).getByRole("link");
  await expect(entry).toContainText("Bob commented on Plan");
  await expect(page.getByRole("button", { name: "Notifications", exact: true })).toBeVisible();
  await entry.click();
  await expect(page).toHaveURL(new RegExp(`/p/${pageId}#cm_`));
  await expect(page.locator(".awiki-thread.active")).toContainText("Which board?");
  // Measured inside the frame: how far the text is from what the reader sees, 0 when on screen.
  const offScreen = () =>
    page
      .frameLocator("iframe")
      .locator("#target")
      .evaluate((el) => {
        const { top, bottom } = el.getBoundingClientRect();
        const away = top >= innerHeight ? top - innerHeight + 1 : Math.min(0, bottom - 1);
        return { away, y: Math.round(scrollY) > 0, state: document.readyState };
      });
  const there = { away: 0, y: true, state: "complete" };
  await expect.poll(offScreen).toEqual(there);
  // Every time, also when the page comes from the cache and loads in another order.
  for (let i = 0; i < 5; i++) {
    await page.reload();
    await expect(page.locator(".awiki-thread.active")).toContainText("Which board?");
    await expect.poll(offScreen, `reload ${i + 1}`).toEqual(there);
  }
  await bob.close();
});
