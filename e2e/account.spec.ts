/**
 * Accounts in a real browser (D30, D33): an admin creates an invite link in
 * the account center, someone else opens it, creates an account and lands on
 * home, then sets a picture, renames themself and changes their password.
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

// A 2×2 red PNG, so the browser's crop-to-square has a real image to draw.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==",
  "base64",
);

test("invite, join, picture, name and password", async ({ browser }) => {
  const adminCtx = await browser.newContext();
  const admin = await adminCtx.newPage();
  await admin.goto(`${app}/account`);
  await expect(admin).toHaveURL(/\/login\?next=%2Faccount$/);
  await admin.fill("input[name=handle]", "admin");
  await admin.fill("input[name=password]", server.bootstrapPassword as string);
  await admin.click("button[type=submit]");
  await expect(admin).toHaveURL(`${app}/account`);
  await expect(admin.getByRole("heading", { name: "Profile", level: 1 })).toBeVisible();

  await admin.getByRole("link", { name: "Invite people" }).click();
  await admin.getByLabel("Note (only admins see it)").fill("Jordan");
  await admin.getByRole("button", { name: "Create invite link" }).click();
  const link = await admin.getByLabel("Invite link").inputValue();
  expect(link).toMatch(new RegExp(`^${app}/invite#[A-Za-z0-9_-]{43}$`));
  await expect(admin.locator("tbody tr").first()).toContainText("Jordan");
  if (process.env.AWIKI_E2E_SHOTS)
    await admin.screenshot({ path: `${process.env.AWIKI_E2E_SHOTS}/account-invites.png` });

  const joinCtx = await browser.newContext();
  const join = await joinCtx.newPage();
  await join.goto(link);
  await expect(join.getByRole("heading", { name: "Join agent-wiki" })).toBeVisible();
  await expect(join).toHaveURL(`${app}/invite`); // the code leaves the address bar
  await join.getByLabel("Your name").fill("Jordan Lee");
  await expect(join.getByLabel("Handle")).toHaveValue("jordan-lee");
  await join.getByLabel("Password").fill("jordans long password");
  if (process.env.AWIKI_E2E_SHOTS)
    await join.screenshot({ path: `${process.env.AWIKI_E2E_SHOTS}/invite.png` });
  await join.getByRole("button", { name: "Create account" }).click();
  await expect(join).toHaveURL(`${app}/`);
  await expect(join.getByRole("heading", { name: "All pages" })).toBeVisible();

  await join.getByRole("button", { name: /^Account/ }).click();
  await join.getByRole("menuitem", { name: "Account settings" }).click();
  await expect(join).toHaveURL(`${app}/account`);
  await join.locator("#awiki-pic-file").setInputFiles({
    name: "me.png",
    mimeType: "image/png",
    buffer: PNG,
  });
  await expect(join.getByText("Picture updated.")).toBeVisible();
  const pic = join.locator(".who img");
  await expect(pic).toHaveAttribute("src", /^\/api\/v1\/users\/usr_[0-9a-z]+\/avatar\?v=/);
  expect(await pic.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(256);

  await join.getByLabel("Display name").fill("Jordan L.");
  await join.getByRole("button", { name: "Save" }).click();
  await expect(join.getByText("Saved.")).toBeVisible();

  await join.getByLabel("Current password").fill("jordans long password");
  await join.getByLabel("New password").fill("an even longer password");
  await join.getByRole("button", { name: "Change password" }).click();
  await expect(join.getByText(/Password changed/)).toBeVisible();
  if (process.env.AWIKI_E2E_SHOTS)
    await join.screenshot({ path: `${process.env.AWIKI_E2E_SHOTS}/account.png`, fullPage: true });

  // The link worked once.
  const again = await (await browser.newContext()).newPage();
  await again.goto(link);
  await expect(again.getByText(/doesn't work any more/)).toBeVisible();

  // The admin sees who used it.
  await admin.reload();
  await expect(admin.locator("tbody tr").first()).toContainText("@jordan-lee");
});
