/**
 * Slide decks and comments on parts of a page in a real browser: v0.4
 * acceptance item 2 (§20.4), a 10-slide deck presents full screen with
 * speaker notes and comments made while presenting are on the slide; then
 * picking an element and an area of a picture (§11.1), and an app that
 * doesn't start (§14.4).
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

const shot = async (page: Page, name: string) => {
  if (process.env.AWIKI_E2E_SHOTS)
    await page.screenshot({ timeout: 10_000, path: `${process.env.AWIKI_E2E_SHOTS}/${name}.png` });
};

async function open(
  page: Page,
  content: string,
  title: string,
  size = { width: 1280, height: 800 },
) {
  await page.setViewportSize(size);
  await page.request.post(`${app}/api/v1/auth/login`, {
    headers: { Origin: app },
    data: { handle: "admin", password: server.bootstrapPassword as string },
  });
  const res = await page.request.post(`${app}/api/v1/pages`, {
    headers: { Origin: app },
    data: { content, title },
  });
  expect(res.status()).toBe(201);
  const { id, kind } = (await res.json()).page as { id: string; kind: string };
  await page.goto(`${app}/p/${id}`);
  return { id, kind, frame: page.frameLocator(".awiki-frame iframe") };
}

const comments = async (page: Page, id: string) =>
  (await (await page.request.get(`${app}/api/v1/pages/${id}/comments`)).json()).items;

const SLIDES = Array.from(
  { length: 10 },
  (_, i) => `<section class="slide"><h1>Topic ${i + 1}</h1><p>Point ${i + 1} of the talk.</p>
  <aside class="notes">Notes for ${i + 1}: breathe.</aside></section>`,
).join("\n");
const DECK = `<!doctype html><html><head><style>
  body { margin: 0; font: 28px system-ui; }
  .slide { box-sizing: border-box; min-height: 100vh; padding: 10vh 8vw; background: #f4f7ff; }
  .slide:nth-of-type(even) { background: #14213d; color: #fff; }
</style></head><body>${SLIDES}</body></html>`;

test("a 10-slide deck presents full screen, with notes and comments on the slide (v0.4 item 2)", async ({
  page,
}) => {
  const { id, kind, frame } = await open(page, DECK, "Quarterly talk");
  expect(kind).toBe("slides");
  const bar = page.locator(".awiki-deck");
  await expect(bar.locator(".n")).toHaveText("1 / 10");
  // Reading: the deck scrolls, and the bar follows.
  await bar.getByRole("button", { name: "Next slide" }).click();
  await expect(bar.locator(".n")).toHaveText("2 / 10");
  await expect(frame.locator("h1", { hasText: "Topic 2" })).toBeInViewport();
  await expect(frame.locator("aside").nth(1)).toBeHidden();
  await shot(page, "slides-read");

  await bar.getByRole("button", { name: "Present" }).click();
  await expect.poll(() => page.evaluate(() => document.fullscreenElement !== null)).toBe(true);
  // One slide, all of the window, notes out of sight.
  const box = () =>
    frame.locator("[data-awiki-current]").evaluate((el) => {
      const b = el.getBoundingClientRect();
      return {
        title: el.querySelector("h1")?.textContent,
        filled: [b.left, b.top, innerWidth - b.right, innerHeight - b.bottom].every(
          (d) => Math.abs(d) < 2,
        ),
        notes: getComputedStyle(el.querySelector("aside") as Element).display,
        window: [innerWidth, innerHeight],
      };
    });
  const whole = await page.evaluate(() => [innerWidth, innerHeight]);
  await expect.poll(box).toEqual({ title: "Topic 2", filled: true, notes: "none", window: whole });
  await expect(frame.locator("h1", { hasText: "Topic 1" }).first()).toBeHidden();
  await page.keyboard.press("ArrowRight");
  await expect(bar.locator(".n")).toHaveText("3 / 10");
  // A click in the slide moves the focus there; the keys go on working.
  await frame.locator("[data-awiki-current] p").click();
  await page.keyboard.press("ArrowRight");
  await expect(bar.locator(".n")).toHaveText("4 / 10");
  await shot(page, "slides-present");

  // The speaker's window: notes, and the same slide in both.
  const popup = page.waitForEvent("popup");
  await bar.getByRole("button", { name: "Speaker notes" }).click();
  const speaker = await popup;
  await expect(speaker.locator(".notes")).toHaveText("Notes for 4: breathe.");
  await speaker.getByRole("button", { name: "Next slide" }).click();
  await expect(bar.locator(".n")).toHaveText("5 / 10");
  await expect(speaker.locator(".notes")).toHaveText("Notes for 5: breathe.");
  await expect(
    speaker.frameLocator("iframe").first().locator("[data-awiki-current] h1"),
  ).toHaveText("Topic 5");
  await shot(speaker, "slides-speaker");
  await speaker.close();
  // Opening that window ends full screen in most browsers. The show went on; back to it.
  const again = bar.getByRole("button", { name: "Full screen" });
  await expect(async () => {
    if (await again.isVisible()) await again.click({ timeout: 1000 });
    expect(await page.evaluate(() => document.fullscreenElement !== null)).toBe(true);
  }).toPass({ timeout: 10_000 });

  // A comment while presenting is on the slide.
  await page.bringToFront();
  await page.mouse.move(400, 300);
  await bar.getByRole("button", { name: "Comment on this slide" }).click();
  const note = page.locator(".awiki-deck-comment");
  await expect(note).toContainText("On slide 5");
  await note.locator("textarea").fill("Add the source here.");
  await shot(page, "slides-comment");
  await note.getByRole("button", { name: "Comment" }).click();
  await expect(note).toHaveCount(0);
  await expect.poll(async () => (await comments(page, id)).length).toBe(1);
  expect((await comments(page, id))[0]).toMatchObject({
    body: "Add the source here.",
    anchor: { type: "slide", index: 4 },
  });

  await page.keyboard.press("g");
  const overview = page.locator(".awiki-overview");
  await expect(overview.locator(".thumb")).toHaveCount(10);
  await expect(overview.locator(".thumb").nth(4).locator(".count")).toHaveText("1");
  await expect(
    overview.locator(".thumb").nth(6).frameLocator("iframe").locator("[data-awiki-current] h1"),
  ).toHaveText("Topic 7");
  await shot(page, "slides-overview");
  await overview.locator(".thumb").nth(6).click();
  await expect(bar.locator(".n")).toHaveText("7 / 10");

  await page.keyboard.press("Escape");
  await expect.poll(() => page.evaluate(() => document.fullscreenElement)).toBeNull();
  await expect(frame.locator("html")).not.toHaveAttribute("data-awiki-present");
  await expect(frame.locator("h1", { hasText: "Topic 7" })).toBeInViewport();

  // A link to a slide opens there.
  await page.goto(`${app}/p/${id}#slide-9`);
  await page.reload();
  await expect(bar.locator(".n")).toHaveText("9 / 10");
  await expect(frame.locator("h1", { hasText: "Topic 9" })).toBeInViewport();
});

const PNG = (() => {
  // 300×150, drawn as SVG: the page needs a picture, not a particular format.
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="150"><rect width="300" height="150" fill="#9ecbff"/><circle cx="220" cy="75" r="40" fill="#d73a49"/></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
})();

test("comments on an element and on an area of a picture (§11.1)", async ({ page }) => {
  const { id, frame } = await open(
    page,
    `<h1>Latency</h1><p>By region.</p>
     <table border="1" cellpadding="8"><tr id="eu"><td>EU</td><td>120 ms</td></tr>
       <tr id="us"><td>US</td><td><a href="https://example.com/">90 ms</a></td></tr></table>
     <p><img id="map" alt="Map" width="300" height="150" src="${PNG}"></p>`,
    "Latency by region",
  );
  await expect(frame.locator("#map")).toBeVisible();
  await page.locator(".awiki-comments-toggle").click();
  const aim = page.getByRole("button", { name: "Comment on a part of the page" });
  await aim.click();
  await frame.locator("#us").hover();
  // The link in the row is picked, not followed.
  await frame.locator("#us a").click();
  const draft = page.locator(".awiki-draft");
  await expect(draft.locator(".awiki-part")).toHaveText("Table row under “Latency”");
  await shot(page, "pick-element");
  await page.getByRole("button", { name: "Wider" }).click();
  await expect(draft.locator(".awiki-part")).toHaveText("Table rows under “Latency”");
  await page.getByRole("button", { name: "Narrower" }).click();
  await draft.locator("textarea").fill("Is this the new region?");
  await draft.locator("button[type=submit]").click();
  await expect(page.locator(".awiki-thread", { hasText: "new region" })).toContainText("Table row");
  expect((await comments(page, id))[0].anchor).toMatchObject({
    type: "element",
    tag: "tr",
    css: "tr#us",
    heading: "Latency",
  });

  await aim.click();
  const b = await frame.locator("#map").boundingBox();
  if (!b) throw new Error("no picture");
  await page.mouse.move(b.x + 150, b.y + 30);
  await page.mouse.down();
  await page.mouse.move(b.x + 200, b.y + 80, { steps: 4 });
  await page.mouse.move(b.x + 270, b.y + 120, { steps: 4 });
  await page.mouse.up();
  await expect(draft.locator(".awiki-part")).toHaveText("Picture, marked area");
  await shot(page, "pick-area");
  await draft.locator("textarea").fill("What is this red dot?");
  await draft.locator("button[type=submit]").click();
  await expect(page.locator(".awiki-thread")).toHaveCount(2);
  const area = (await comments(page, id)).find((t: { anchor: { type: string } }) =>
    t.anchor.type.startsWith("image"),
  ) as { anchor: { rect: Record<string, number> } };
  expect(area.anchor.rect.x).toBeCloseTo(0.5, 1);
  expect(area.anchor.rect.y).toBeCloseTo(0.2, 1);
  expect(area.anchor.rect.w).toBeCloseTo(0.4, 1);
  expect(area.anchor.rect.h).toBeCloseTo(0.6, 1);
  // Picking is over: links work again and the page is as it was.
  await expect(frame.locator("[data-awiki-pick]")).toHaveCount(0);
});

test("presenting and the page list on a phone", async ({ browser }) => {
  const viewport = { width: 390, height: 780 };
  const context = await browser.newContext({ viewport, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  const { frame } = await open(page, DECK, "Pocket talk", viewport);
  const bar = page.locator(".awiki-deck");
  await expect(bar.locator(".n")).toHaveText("1 / 10");
  await shot(page, "phone-slides");
  await bar.getByRole("button", { name: "Present" }).tap();
  await bar.getByRole("button", { name: "Speaker notes" }).tap();
  const notes = page.locator(".awiki-deck-notes");
  await expect(notes).toContainText("Notes for 1: breathe.");
  await expect(frame.locator("[data-awiki-current] h1")).toHaveText("Topic 1");
  await shot(page, "phone-present");
  // The slide keeps its shape and the notes are under it, not over it.
  const slide = await page.locator(".awiki-frame").boundingBox();
  const under = await notes.boundingBox();
  expect((slide?.y ?? 0) + (slide?.height ?? 0)).toBeLessThanOrEqual((under?.y ?? 0) + 1);
  await bar.getByRole("button", { name: /^Exit/ }).tap();
  await expect(notes).toHaveCount(0);

  await page.goto(`${app}/`);
  const row = page.locator("tbody tr", { hasText: "Pocket talk" });
  await expect(row).toBeVisible();
  await shot(page, "phone-home");
  // Nothing is wider than the screen.
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await context.close();
});

test("picking on a phone", async ({ browser }) => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 780 },
    hasTouch: true,
    isMobile: true,
  });
  const page = await context.newPage();
  const { frame } = await open(page, "<h1>Trip</h1><ul><li>One</li><li>Two</li></ul>", "Trip", {
    width: 390,
    height: 780,
  });
  await expect(frame.locator("h1")).toBeVisible();
  await page.locator(".awiki-comments-toggle").tap();
  await page.getByRole("button", { name: "Comment on a part of the page" }).tap();
  await frame.locator("li").nth(1).tap();
  const sheet = page.locator(".awiki-pick-sheet");
  await expect(sheet).toContainText("List item");
  await shot(page, "pick-phone");
  await sheet.getByRole("button", { name: "Comment" }).tap();
  await expect(page.locator(".awiki-draft .awiki-part")).toHaveText("List item under “Trip”");
  await context.close();
});
