/**
 * Handing a thread to the author's agent from the reader (#100, §11.5): the
 * reviewer clicks "Hand to author's agent", the agent's `awiki watch` claims
 * it, and the thread shows its progress live through to "Fixed in v2".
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

test("hand off: from a click in the reader to Fixed in v2", async ({ page: tab }) => {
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

  // The authoring agent's CLI, in its own session.
  const home = await mkdtemp(join(tmpdir(), "awiki-e2e-cli-"));
  const env = {
    ...process.env,
    AWIKI_URL: app,
    AWIKI_TOKEN: secret,
    AWIKI_AGENT_SESSION: "sess-e2e",
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_STATE_HOME: join(home, "state"),
  };
  const awiki = async (...args: string[]) =>
    JSON.parse((await run(process.execPath, [CLI, ...args, "--json"], { env, cwd: home })).stdout);
  const file = join(home, "report.html");
  await writeFile(file, "<h1>Latency</h1><p id=stat>p99 dropped by 18%</p>");
  const id = (await awiki("publish", file, "--title", "Latency")).page.id as string;

  // The reviewer comments on the whole page and hands the thread off.
  await tab.goto(`${app}/p/${id}`);
  await expect(tab.frameLocator("iframe").locator("#stat")).toBeVisible();
  await tab.locator(".awiki-comments-toggle").click();
  await tab.getByRole("button", { name: /comment on the page/i }).click();
  await tab.locator(".awiki-draft textarea").fill("Is this p95 or p99?");
  await tab.locator(".awiki-draft button[type=submit]").click();
  const thread = tab.locator(".awiki-thread", { hasText: "Is this p95 or p99?" });
  await thread.click();
  await thread.getByRole("button", { name: "Hand to author's agent" }).click();
  const status = thread.locator(".awiki-handoff");
  await expect(status).toHaveText(/Handed to @admin's agent/);
  await expect(thread.getByRole("button", { name: "Hand to author's agent" })).toHaveCount(0);

  // The agent picks it up; the reader follows without a reload.
  const got = await awiki("watch", "--once", "--timeout", "10");
  const ho = got.handoff.id as string;
  expect(got.thread.body.text).toBe("Is this p95 or p99?");
  await expect(status).toHaveText(/picked this up/, { timeout: 2_000 });
  await awiki("handoff", "working", ho, "--note", "Relabelling the axis.");
  await expect(status).toHaveText(/Agent is working on this… Relabelling the axis\./, {
    timeout: 2_000,
  });
  if (process.env.AWIKI_E2E_SHOTS)
    await tab.screenshot({ path: `${process.env.AWIKI_E2E_SHOTS}/handoff-working.png` });

  await writeFile(file, "<h1>Latency</h1><p id=stat>p99 (ms) dropped by 18%</p>");
  expect((await awiki("publish", file)).version.number).toBe(2);
  await awiki("handoff", "done", ho, "--version", "2");
  await expect(tab.locator(".awiki-version")).toHaveText("v2", { timeout: 2_000 });
  await expect(tab.getByText("No open comments.")).toBeVisible({ timeout: 2_000 });
  await tab.getByRole("tab", { name: /Resolved/ }).click();
  const done = tab.locator(".awiki-thread.resolved", { hasText: "Is this p95 or p99?" });
  await expect(done.locator(".awiki-handoff")).toHaveText(/Fixed in v2\./);
  await expect(done).toContainText("Resolved by");
  if (process.env.AWIKI_E2E_SHOTS)
    await tab.screenshot({ path: `${process.env.AWIKI_E2E_SHOTS}/handoff-done.png` });

  // An agent that is already waiting gets the next one within 2 s (§20.2).
  await tab.getByRole("tab", { name: /Open/ }).click();
  await tab.getByRole("button", { name: /comment on the page/i }).click();
  await tab.locator(".awiki-draft textarea").fill("And the unit?");
  await tab.locator(".awiki-draft button[type=submit]").click();
  const second = tab.locator(".awiki-thread", { hasText: "And the unit?" });
  await second.click();
  const waiting = awiki("watch", "--once", "--timeout", "20").then((w) => ({ w, at: Date.now() }));
  // Long enough for the CLI to start and the server to hold its request.
  await tab.waitForTimeout(1_000);
  const clicked = Date.now();
  await second.getByRole("button", { name: "Hand to author's agent" }).click();
  const { w, at } = await waiting;
  expect(w.thread.body.text).toBe("And the unit?");
  expect(at - clicked).toBeLessThan(2_000);

  await rm(home, { recursive: true, force: true });
});
