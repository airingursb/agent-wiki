/**
 * Sign-in and CLI login approval in a real browser (§12.6, §12.7): a wrong
 * password is marked on its field and keeps the handle, the right one lands on
 * `next`, and an `awiki login` started over the API is approved from the page.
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
    await page.screenshot({ path: `${process.env.AWIKI_E2E_SHOTS}/${name}.png`, fullPage: true });
};

test("signs in after a wrong password and approves a CLI login", async ({ page, request }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const start = await request.post(`${app}/api/v1/auth/cli/start`, {
    data: { client: "awiki/0.1.0 node/22" },
  });
  expect(start.status()).toBe(201);
  const { code, poll_token } = (await start.json()) as { code: string; poll_token: string };

  await page.goto(`${app}/login/cli?code=${code}`);
  await expect(page).toHaveURL(/\/login\?next=/);
  await expect(page.getByText("Sign in to approve a login from your terminal.")).toBeVisible();
  await shot(page, "login");

  await page.getByLabel("Handle").fill("admin");
  await page.getByLabel("Password").fill("not the password");
  await page.getByRole("button", { name: "Sign in" }).click();
  const password = page.getByLabel("Password");
  await expect(password).toHaveAttribute("aria-invalid", "true");
  await expect(page.getByRole("alert")).toHaveText("Wrong handle or password.");
  await expect(page.getByLabel("Handle")).toHaveValue("admin");
  await expect(password).toBeFocused();
  await shot(page, "login-error");

  await password.fill(server.bootstrapPassword as string);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(`${app}/login/cli?code=${code}`);
  await expect(page.getByRole("heading", { name: "Approve a CLI login" })).toBeVisible();
  await expect(page.getByText(code, { exact: true })).toBeVisible();
  await expect(page.getByText("awiki/0.1.0 node/22")).toBeVisible();
  await shot(page, "login-cli");

  await page.getByRole("checkbox", { name: /^share/ }).uncheck();
  await page.getByRole("button", { name: "Approve" }).click();
  await expect(page.getByRole("heading", { name: "Approved" })).toBeVisible();
  await shot(page, "login-cli-approved");

  const polled = await request.post(`${app}/api/v1/auth/cli/poll`, { data: { poll_token } });
  const got = (await polled.json()) as { state: string; token_info: { scopes: string[] } };
  expect(got.state).toBe("approved");
  expect(got.token_info.scopes).toEqual(["read", "write", "comment"]);

  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto(`${app}/login`);
  await shot(page, "login-dark");
});
