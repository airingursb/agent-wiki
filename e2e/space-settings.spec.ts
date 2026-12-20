/**
 * Space settings in a real browser (D35): create a team space from the home
 * sidebar, give it a picture, change its defaults, add a member, and see the
 * read-only view that member gets.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, request, test } from "@playwright/test";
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

test("creates a team space, sets its picture and members", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.goto(`${app}/login`);
  await page.getByLabel("Handle").fill("admin");
  await page.getByLabel("Password").fill(server.bootstrapPassword as string);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(`${app}/`);

  // A second person, signed up through an invite.
  const invite = await page.request.post(`${app}/api/v1/invites`, {
    headers: { Origin: app },
    data: { role: "member", expires_in_days: 7 },
  });
  const { code } = await invite.json();
  const jordan = await request.newContext({ baseURL: app });
  const joined = await jordan.post("/api/v1/invites/accept", {
    headers: { Origin: app },
    data: { code, handle: "jordan", display_name: "Jordan Lee", password: "a long password 123" },
  });
  expect(joined.status()).toBeLessThan(300);

  // New space from the sidebar.
  await page.getByRole("button", { name: "New team space" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Title").fill("Engineering");
  await expect(dialog.getByLabel("Name")).toHaveValue("engineering");
  await dialog.getByLabel("Name").fill("eng");
  await shot(page, "space-new");
  await dialog.getByRole("button", { name: "Create space" }).click();
  await expect(page).toHaveURL(`${app}/spaces/eng/settings#members`);
  await expect(page.getByRole("heading", { name: "Members" })).toBeVisible();
  await expect(page.locator("tbody tr")).toHaveCount(1);
  await expect(page.locator("tbody tr").first()).toContainText("Last admin");

  await page.getByLabel("Add someone").fill("jordan");
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await expect(page.getByRole("status")).toHaveText("@jordan is now editor.");
  await expect(page.locator("tbody tr")).toHaveCount(2);
  await shot(page, "space-members");

  // General: picture and default visibility.
  await page.getByRole("link", { name: "General" }).click();
  const png = await page.evaluate(async () => {
    const c = document.createElement("canvas");
    c.width = 300;
    c.height = 200;
    const g = c.getContext("2d") as CanvasRenderingContext2D;
    g.fillStyle = "#8250df";
    g.fillRect(0, 0, 300, 200);
    g.fillStyle = "#fff";
    g.font = "bold 120px sans-serif";
    g.fillText("E", 110, 145);
    return c.toDataURL("image/png").split(",")[1] as string;
  });
  await page.locator("#awiki-space-pic").setInputFiles({
    name: "eng.png",
    mimeType: "image/png",
    buffer: Buffer.from(png, "base64"),
  });
  await expect(page.getByRole("status")).toHaveText("Picture updated.");
  await expect(page.locator(".who img")).toHaveAttribute(
    "src",
    /\/api\/v1\/spaces\/eng\/avatar\?v=/,
  );
  await page.getByLabel("Everyone signed in").check();
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Saved.")).toBeVisible();
  await shot(page, "space-general");

  // Home shows the space with its title and picture.
  await page.goto(`${app}/`);
  const item = page.getByRole("button", { name: "Engineering" });
  await expect(item).toBeVisible();
  await expect(item.locator("img")).toHaveAttribute("src", /\/api\/v1\/spaces\/eng\/avatar/);
  await item.hover();
  await shot(page, "space-sidebar");

  // A page published to the space starts internal.
  const pub = await page.request.post(`${app}/api/v1/pages`, {
    headers: { Origin: app },
    data: { content: "<h1>Plan</h1>", title: "Plan", space: "eng" },
  });
  expect((await pub.json()).page.visibility).toBe("internal");

  // Jordan, an editor, sees the settings read-only.
  const state = await jordan.storageState();
  const ctx = await page.context().browser()?.newContext({ storageState: state });
  const jp = await ctx?.newPage();
  if (!jp) throw new Error("no page");
  await jp.setViewportSize({ width: 1280, height: 820 });
  await jp.goto(`${app}/spaces/eng/settings#members`);
  await expect(jp.getByText("You're an editor here.")).toBeVisible();
  await expect(jp.getByLabel("Add someone")).toHaveCount(0);
  await expect(jp.locator("tbody tr")).toHaveCount(2);
  await shot(jp, "space-members-readonly");
  await ctx?.close();
  await jordan.dispose();
});
