/**
 * Live updates in a real browser (#97, §8.8): an agent publishes v2 with the
 * CLI while the page is open; the reader swaps it in within 2 s and keeps the
 * reader at the same heading; a new comment shows up without a reload.
 */
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import {
  loadStartConfig,
  type RunningServer,
  startServer,
} from "../packages/server/dist/start/index.js";

const run = promisify(execFile);
const CLI = fileURLToPath(new URL("../packages/cli/dist/bin.js", import.meta.url));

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

const filler = (n: number) =>
  Array.from({ length: n }, (_, i) => `<p>Paragraph ${i + 1} of the section.</p>`).join("");
const page = (numbers: string) => `<h1>Summary</h1>${filler(30)}
<h2 id="numbers">Numbers</h2><p id="stat">${numbers}</p>${filler(40)}
<h2 id="next">Next steps</h2>${filler(20)}`;

test("live reload: the CLI publishes v2 and the open reader shows it", async ({ page: tab }) => {
  await tab.setViewportSize({ width: 1280, height: 800 });
  await tab.goto(`${app}/`);
  await tab.fill("input[name=handle]", "admin");
  await tab.fill("input[name=password]", server.bootstrapPassword as string);
  await tab.click("button[type=submit]");
  await expect(tab.getByRole("heading", { name: "All pages" })).toBeVisible();
  const tok = await tab.request.post(`${app}/api/v1/tokens`, {
    headers: { Origin: app },
    data: { name: "agent" },
  });
  const secret = ((await tok.json()) as { secret: string }).secret;

  // The agent's CLI, with its own home.
  const home = await mkdtemp(join(tmpdir(), "awiki-e2e-cli-"));
  const env = {
    ...process.env,
    AWIKI_URL: app,
    AWIKI_TOKEN: secret,
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_STATE_HOME: join(home, "state"),
  };
  const awiki = async (...args: string[]) =>
    JSON.parse((await run(process.execPath, [CLI, ...args, "--json"], { env, cwd: home })).stdout);
  const file = join(home, "report.html");
  await writeFile(file, page("p99 latency: 120 ms"));
  const v1 = await awiki("publish", file, "--title", "Latency");
  const id = v1.page.id as string;

  await tab.goto(`${app}/p/${id}`);
  const frame = tab.frameLocator("iframe");
  await expect(frame.locator("#stat")).toHaveText("p99 latency: 120 ms");
  await expect(tab.locator(".awiki-version")).toHaveText("v1");
  await frame.locator("#numbers").evaluate((h) => h.scrollIntoView({ block: "start" }));
  await expect
    .poll(() =>
      frame.locator("#numbers").evaluate((h) => Math.round(h.getBoundingClientRect().top)),
    )
    .toBeLessThan(60);
  // Let the shell hear the scroll before the new version arrives.
  await tab.waitForTimeout(300);

  await writeFile(file, page("p99 latency: 98 ms"));
  const published = Date.now();
  expect((await awiki("publish", file)).version.number).toBe(2);
  await expect(tab.locator(".awiki-version")).toHaveText("v2", { timeout: 2_000 });
  await expect(frame.locator("#stat")).toHaveText("p99 latency: 98 ms", { timeout: 2_000 });
  expect(Date.now() - published).toBeLessThan(2_500);
  await expect(tab.getByRole("status")).toHaveText(/Now showing v2/);

  // Still at the same heading.
  await expect
    .poll(() =>
      frame.locator("#numbers").evaluate((h) => Math.round(h.getBoundingClientRect().top)),
    )
    .toBeLessThan(60);
  await expect
    .poll(() => frame.locator("body").evaluate(() => window.scrollY))
    .toBeGreaterThan(200);
  if (process.env.AWIKI_E2E_SHOTS)
    await tab.screenshot({ path: `${process.env.AWIKI_E2E_SHOTS}/live-reload.png` });

  // Threads refresh when someone comments elsewhere.
  await expect(tab.locator(".awiki-comments-toggle")).not.toContainText("1");
  await awiki("comment", id, "--body", "Where is v1's number from?");
  await expect(tab.locator(".awiki-comments-toggle")).toContainText("1", { timeout: 2_000 });

  await rm(home, { recursive: true, force: true });
});
