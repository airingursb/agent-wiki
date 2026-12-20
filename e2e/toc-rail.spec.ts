/**
 * The TOC rail (design §8.2) in a real browser: collapsed by default, opens on
 * hover over the page, jumps the sandboxed page to a heading, scrolls it with
 * the wheel, and pins into a column that is remembered across page loads.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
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

const SECTIONS = ["Overview", "Setup", "Usage", "Limits", "Changelog"];

function longPage(): string {
  const filler = "<p>Lorem ipsum dolor sit amet, consectetur adipiscing elit.</p>".repeat(30);
  const body = SECTIONS.map((s) => `<h2>${s}</h2>${filler}<h3>${s} details</h3>${filler}`).join("");
  return `<!doctype html><html><head><title>Long page</title></head><body>${body}</body></html>`;
}

let server: RunningServer;
let dataDir: string;
let app: string;
let pageId: string;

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

async function signInAndPublish(page: Page): Promise<void> {
  await page.goto(`${app}/login`);
  await page.fill("input[name=handle]", "admin");
  await page.fill("input[name=password]", server.bootstrapPassword as string);
  await page.click("button[type=submit]");
  await expect(page).toHaveURL(`${app}/`);
  if (pageId) return;
  const res = await page.request.post(`${app}/api/v1/pages`, {
    headers: { Origin: app },
    data: { content: longPage(), title: "Long page" },
  });
  expect(res.status()).toBe(201);
  pageId = ((await res.json()) as { page: { id: string } }).page.id;
}

const pageScroll = (page: Page) =>
  page.frames()[1]?.evaluate(() => window.scrollY) ?? Promise.resolve(-1);

test("collapsed rail, hover to open, jump, wheel, pin", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await signInAndPublish(page);
  await page.goto(`${app}/p/${pageId}`);

  const nav = page.getByRole("navigation", { name: "Contents" });
  const ticks = nav.locator(".awiki-toc-tick");
  await expect(ticks).toHaveCount(SECTIONS.length * 2);
  await expect(nav).toHaveClass(/toc-collapsed/);
  const frameBox = await page.locator(".awiki-frame").boundingBox();
  expect(frameBox?.x).toBeLessThanOrEqual(40); // the page keeps the full width

  if (process.env.AWIKI_E2E_SHOTS)
    await page.screenshot({ path: `${process.env.AWIKI_E2E_SHOTS}/collapsed.png` });

  // Hover opens the list over the page without moving it.
  await nav.locator(".awiki-toc-ticks").hover();
  await expect(nav).toHaveClass(/toc-open/);
  expect((await page.locator(".awiki-frame").boundingBox())?.x).toBe(frameBox?.x);

  // Clicking an entry scrolls the sandboxed page there and marks it current.
  await nav.getByRole("button", { name: "Limits", exact: true }).click();
  await expect.poll(() => pageScroll(page)).toBeGreaterThan(1000);
  await expect(nav.getByRole("button", { name: "Limits", exact: true })).toHaveAttribute(
    "aria-current",
    "location",
  );

  // The wheel over the rail scrolls the page.
  const before = await pageScroll(page);
  await nav.locator(".awiki-toc-ticks").hover();
  await page.mouse.wheel(0, -400);
  await expect.poll(() => pageScroll(page)).toBeLessThan(before);

  // Scrub: press near the top of the rail and drag to the bottom.
  const rail = await nav.locator(".awiki-toc-ticks").boundingBox();
  if (!rail) throw new Error("no rail");
  const x = rail.x + rail.width / 2;
  await page.mouse.move(x, rail.y + 2);
  await page.mouse.down();
  await expect.poll(() => pageScroll(page)).toBeLessThan(200);
  await page.mouse.move(x, rail.y + rail.height - 2, { steps: 8 });
  await page.mouse.up();
  await expect(nav.getByRole("button", { name: "Changelog details" })).toHaveAttribute(
    "aria-current",
    "location",
  );
  if (process.env.AWIKI_E2E_SHOTS)
    await page.screenshot({ path: `${process.env.AWIKI_E2E_SHOTS}/open.png` });

  // Leaving closes it.
  await page.mouse.move(700, 400);
  await expect(nav).toHaveClass(/toc-collapsed/);

  // Pin: a column that pushes the page, remembered on the next load.
  await nav.locator(".awiki-toc-ticks").hover();
  await nav.getByRole("button", { name: "Pin contents" }).click();
  await expect(nav).toHaveClass(/toc-pinned/);
  await expect.poll(async () => (await page.locator(".awiki-frame").boundingBox())?.x).toBe(248);
  if (process.env.AWIKI_E2E_SHOTS)
    await page.screenshot({ path: `${process.env.AWIKI_E2E_SHOTS}/pinned.png` });
  await page.reload();
  await expect(page.getByRole("navigation", { name: "Contents" })).toHaveClass(/toc-pinned/);
  await page.getByRole("button", { name: "Unpin contents" }).click();
  await expect(page.getByRole("navigation", { name: "Contents" })).toHaveClass(/toc-collapsed/);
});

test("narrow windows keep the rail and offer no pin", async ({ page }) => {
  await page.setViewportSize({ width: 600, height: 800 });
  await signInAndPublish(page);
  await page.evaluate(() => localStorage.setItem("awiki.toc.pinned", "1"));
  await page.goto(`${app}/p/${pageId}`);
  const nav = page.getByRole("navigation", { name: "Contents" });
  await expect(nav).toHaveClass(/toc-collapsed/);
  await nav.locator(".awiki-toc-ticks").hover();
  await expect(nav).toHaveClass(/toc-open/);
  await expect(nav.getByRole("button", { name: /pin contents/i })).toHaveCount(0);
});
