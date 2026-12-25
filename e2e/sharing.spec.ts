/**
 * Asking for access and share links in a real browser (#135, D38, §20.3 item 3):
 * a member hits a private page and asks from the not-found page, the owner
 * approves from the notification, and the member can read. A visitor opens a
 * share link signed out, signs in, and lands on the page.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Browser, expect, type Page, test } from "@playwright/test";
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

const PASSWORD = "correct horse battery";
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
  const passwordHash = await hashPassword(PASSWORD);
  await transaction(server.db, async (ctx) => {
    await createUser(ctx, { handle: "owner", displayName: "Olivia Owner", passwordHash });
    await createUser(ctx, { handle: "bob", displayName: "Bob", passwordHash });
    await createUser(ctx, { handle: "vic", displayName: "Vic", passwordHash, role: "visitor" });
  });
});

test.afterAll(async () => {
  await server?.close();
  await rm(dataDir, { recursive: true, force: true });
});

const shot = async (page: Page, name: string) => {
  if (process.env.AWIKI_E2E_SHOTS)
    await page.screenshot({ path: `${process.env.AWIKI_E2E_SHOTS}/${name}.png` });
};

/** Fills the sign-in form the page is on. */
async function signIn(page: Page, handle: string) {
  await page.getByLabel("Handle").fill(handle);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
}

async function ownerWithPage(browser: Browser, title: string) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  await page.goto(`${app}/login`);
  await signIn(page, "owner");
  await expect(page).toHaveURL(`${app}/`);
  const made = await page.request.post(`${app}/api/v1/pages`, {
    headers: { Origin: app },
    data: { title, content: `<h1>${title}</h1><p>Details.</p>` },
  });
  expect(made.status()).toBe(201);
  const id = ((await made.json()) as { page: { id: string } }).page.id;
  return { ctx, page, id };
}

test("a member asks for a private page, the owner approves, the member reads it", async ({
  browser,
}) => {
  const owner = await ownerWithPage(browser, "Launch plan");
  const memberCtx = await browser.newContext();
  const member = await memberCtx.newPage();
  await member.goto(`${app}/p/${owner.id}`);
  await signIn(member, "bob");
  await expect(member.getByRole("heading", { name: "Page not found" })).toBeVisible();
  await expect(member.locator("body")).not.toContainText("Launch plan");
  await member.getByLabel("Message (optional)").fill("I review it on Monday.");
  await shot(member, "request-form");
  await member.getByRole("button", { name: "Ask for access" }).click();
  await expect(member.getByRole("heading", { name: "Request sent" })).toBeVisible();
  await expect(member).toHaveURL(`${app}/p/${owner.id}?asked=1`);
  await shot(member, "request-sent");

  // The owner's bell leads to the share menu, open at the request.
  await owner.page.goto(app);
  await owner.page.getByRole("button", { name: "Notifications, 1 unread" }).click();
  await owner.page
    .getByRole("region", { name: "Notifications" })
    .getByRole("link", { name: /Bob asks to read Launch plan/ })
    .click();
  const menu = owner.page.getByRole("dialog", { name: "Share" });
  await expect(menu).toBeVisible();
  await expect(owner.page.locator(".awiki-share-badge")).toContainText("1 request");
  const requests = menu.getByRole("region", { name: "Access requests" });
  await expect(requests).toContainText("I review it on Monday.");
  await shot(owner.page, "share-request");
  await requests.getByRole("button", { name: "Approve @bob" }).click();
  await expect(requests).toBeHidden();
  await expect(menu.getByLabel("Access for @bob")).toHaveValue("read");

  await member.getByRole("link", { name: "Check again" }).click();
  await expect(member.frameLocator("iframe").locator("h1")).toHaveText("Launch plan");
  await memberCtx.close();
  await owner.ctx.close();
});

test("a visitor opens a share link signed out, signs in and lands on the page", async ({
  browser,
}) => {
  const owner = await ownerWithPage(browser, "Partner brief");
  await owner.page.goto(`${app}/p/${owner.id}`);
  await owner.page.locator(".awiki-share-badge").click();
  const links = owner.page
    .getByRole("dialog", { name: "Share" })
    .getByRole("region", { name: "Share links" });
  await links.getByRole("button", { name: "New link" }).click();
  await links.getByLabel("Note, only managers see it").fill("Vic");
  await links.scrollIntoViewIfNeeded();
  await shot(owner.page, "share-link-form");
  await links.getByRole("button", { name: "Create link" }).click();
  const url = await links.getByLabel("New share link").inputValue();
  expect(url).toMatch(new RegExp(`^${app}/share#[A-Za-z0-9_-]{43}$`));
  await expect(links).toContainText("Can read · 0 of 1 used");
  await shot(owner.page, "share-link-made");

  const requested: string[] = [];
  const visitorCtx = await browser.newContext();
  const visitor = await visitorCtx.newPage();
  visitor.on("request", (r) => requested.push(r.url()));
  await visitor.goto(url);
  await expect(visitor).toHaveURL(`${app}/share`);
  await shot(visitor, "share-signed-out");
  await visitor.getByRole("link", { name: "Sign in" }).click();
  await signIn(visitor, "vic");
  await expect(visitor).toHaveURL(`${app}/share`);
  await expect(visitor.locator("main")).toContainText("Vic (@vic)");
  await shot(visitor, "share-signed-in");
  await visitor.getByRole("button", { name: "Open the page" }).click();
  await expect(visitor).toHaveURL(`${app}/p/${owner.id}`);
  await expect(visitor.frameLocator("iframe").locator("h1")).toHaveText("Partner brief");
  // The secret never travels in a request's path or query.
  const secret = url.split("#")[1] as string;
  expect(requested.filter((u) => u.replace(/#.*/, "").includes(secret))).toEqual([]);

  // Used up: the same link is dead for the next person, and gone from the owner's list.
  await visitor.request.post(`${app}/api/v1/auth/logout`, { headers: { Origin: app }, data: {} });
  await visitor.goto(url);
  await visitor.getByRole("link", { name: "Sign in" }).click();
  await signIn(visitor, "bob");
  await visitor.getByRole("button", { name: "Open the page" }).click();
  await expect(visitor.getByRole("alert")).toContainText("This share link doesn't work.");
  await owner.page.reload();
  await owner.page.locator(".awiki-share-badge").click();
  await expect(links.getByRole("button", { name: /^Revoke/ })).toHaveCount(0);
  await visitorCtx.close();
  await owner.ctx.close();
});
