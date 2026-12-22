/**
 * Highlight comments in a real browser (D32): select text in the page,
 * comment from the shell, see it highlighted, reply, resolve; then publish a
 * new version without the quoted text and see the thread orphaned.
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

const BODY = `<h1>Summary</h1>
<p id="lead">The p99 latency dropped by 18% after the cache.</p>
<h2>Numbers</h2><p>Error rate stayed flat.</p>`;

test("comments: select, comment, highlight, reply, resolve, orphan", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${app}/`);
  await page.fill("input[name=handle]", "admin");
  await page.fill("input[name=password]", server.bootstrapPassword as string);
  await page.click("button[type=submit]");
  await expect(page.getByRole("heading", { name: "All pages" })).toBeVisible();

  const res = await page.request.post(`${app}/api/v1/pages`, {
    headers: { Origin: app },
    data: { content: BODY, title: "Latency" },
  });
  const pub = (await res.json()) as { page: { id: string }; version: { id: string } };
  await page.goto(`${app}/p/${pub.page.id}`);
  const frame = page.frameLocator("iframe");
  await expect(frame.locator("#lead")).toBeVisible();

  // Select "p99 latency dropped by 18%" inside the sandboxed page.
  await frame.locator("#lead").evaluate((p) => {
    const text = p.firstChild as Text;
    const start = text.data.indexOf("p99");
    const r = document.createRange();
    r.setStart(text, start);
    r.setEnd(text, start + "p99 latency dropped by 18%".length);
    const sel = getSelection();
    sel?.removeAllRanges();
    sel?.addRange(r);
    document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
  });
  await page.locator(".awiki-select-comment").click();
  await expect(page.locator(".awiki-draft .awiki-quote")).toHaveText("p99 latency dropped by 18%");
  await page.locator(".awiki-draft textarea").fill("Which dashboard is this from?");
  await page.locator(".awiki-draft button[type=submit]").click();
  const thread = page.locator(".awiki-thread", { hasText: "Which dashboard" });
  await expect(thread).toBeVisible();
  await expect(page.locator(".awiki-comments-toggle")).toContainText("1");

  // The bridge highlights it (CSS Custom Highlight API) without touching the page's DOM.
  await expect
    .poll(() =>
      frame.locator("body").evaluate(() => {
        const h = (CSS as unknown as { highlights: Map<string, { size: number }> }).highlights;
        return (h.get("awiki-comment")?.size ?? 0) + (h.get("awiki-comment-active")?.size ?? 0);
      }),
    )
    .toBe(1);
  expect(await frame.locator("#lead").evaluate((p) => p.children.length)).toBe(0);

  const api = await page.request.get(`${app}/api/v1/pages/${pub.page.id}/comments`);
  const [stored] = (await api.json()).items;
  expect(stored.anchor).toMatchObject({
    type: "text",
    quote: { exact: "p99 latency dropped by 18%", prefix: "Summary\nThe " },
    heading: "Summary",
  });
  expect(stored.anchor_version).toEqual({ id: pub.version.id, number: 1 });

  await thread.click();
  await thread.getByRole("button", { name: "Reply" }).click();
  await thread.locator("textarea").fill("Grafana, prod board.");
  await thread.getByRole("button", { name: "Reply" }).click();
  await expect(thread).toContainText("Grafana, prod board.");
  if (process.env.AWIKI_E2E_SHOTS)
    await page.screenshot({ path: `${process.env.AWIKI_E2E_SHOTS}/comments.png` });

  await thread.getByRole("button", { name: "Resolve" }).click();
  await expect(page.getByText("No open comments.")).toBeVisible();
  await page.getByRole("tab", { name: /Resolved/ }).click();
  await expect(page.locator(".awiki-thread.resolved")).toContainText("Resolved by");
  await page.locator(".awiki-thread.resolved").getByRole("button", { name: "Reopen" }).click();
  await page.getByRole("tab", { name: /Open/ }).click();
  await expect(thread).toBeVisible();

  const publish = async (content: string, base: string) => {
    const res = await page.request.post(`${app}/api/v1/pages/${pub.page.id}/versions`, {
      headers: { Origin: app },
      data: { content, base_version: base },
    });
    expect(res.status()).toBe(201);
    return (await res.json()).version.id as string;
  };
  const highlighted = () =>
    frame.locator("body").evaluate(() => {
      const all = (CSS as unknown as { highlights: Map<string, Iterable<Range>> }).highlights;
      return ["awiki-comment", "awiki-comment-active"].flatMap((name) =>
        [...(all.get(name) ?? [])].map(String),
      );
    });

  // v2 moves the sentence and edits it lightly: the comment stays with it (#101).
  const v2 = await publish(
    "<h1>Overview</h1><p>New first paragraph.</p><p id=moved>Our p99 latency dropped by 21% since.</p>",
    pub.version.id,
  );
  await page.reload();
  await expect(frame.locator("#moved")).toBeVisible();
  await expect.poll(highlighted).toEqual(["p99 latency dropped by 21%"]);
  await page.locator(".awiki-comments-toggle").click();
  await expect(thread).toBeVisible();
  await expect(page.locator(".awiki-orphans")).toHaveCount(0);

  // v3 drops the sentence: the thread is listed as orphaned, with a link to v1.
  await publish("<h1>Summary</h1><p>Rewritten.</p>", v2);
  await page.reload();
  await page.locator(".awiki-comments-toggle").click();
  const orphans = page.locator(".awiki-orphans");
  await expect(orphans).toContainText("No longer found in this version");
  await expect(orphans).toContainText("Which dashboard is this from?");
  await expect(orphans.getByRole("link")).toHaveAttribute("href", `/p/${pub.page.id}@1`);
  if (process.env.AWIKI_E2E_SHOTS)
    await page.screenshot({ path: `${process.env.AWIKI_E2E_SHOTS}/comments-orphaned.png` });
});
