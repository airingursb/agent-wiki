/**
 * What the server's own browser makes (§14.5–14.7, D47): v0.4 acceptance item 3
 * (§20.4), a PDF with selectable text and the right number of pages, and
 * covers, the text of an app, and what a page can reach from there.
 */
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { chromium, expect, test } from "@playwright/test";
import {
  loadStartConfig,
  type RunningServer,
  startServer,
} from "../packages/server/dist/start/index.js";

const run = promisify(execFile);
const CLI = fileURLToPath(new URL("../packages/cli/dist/bin.js", import.meta.url));

/** Something on the server's own network that pages must not reach. */
let inside: { url: string; hits: string[]; close: () => Promise<void> };
let server: RunningServer;
let dir: string;
let app: string;
let env: NodeJS.ProcessEnv;

async function listen(onHit: (path: string) => void) {
  const srv = createServer((req, res) => {
    onHit(req.url ?? "");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.end("SECRET");
  });
  await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", ok));
  return {
    port: (srv.address() as AddressInfo).port,
    close: () => new Promise<void>((ok) => srv.close(() => ok())),
  };
}

test.beforeAll(async ({ request }) => {
  dir = await mkdtemp(join(tmpdir(), "awiki-e2e-"));
  const hits: string[] = [];
  const secret = await listen((path) => hits.push(path));
  inside = { url: `http://127.0.0.1:${secret.port}`, hits, close: secret.close };
  const [a, b] = [await listen(() => {}), await listen(() => {})];
  await Promise.all([a.close(), b.close()]);
  const { config } = loadStartConfig({
    flags: {
      data: join(dir, "data"),
      publicUrl: `http://localhost:${a.port}`,
      contentUrl: `http://127.0.0.1:${b.port}`,
      bootstrapAdmin: "admin",
    },
    // CI machines refuse the user namespaces Chromium's sandbox is made of.
    env: { AWIKI_CHROMIUM: chromium.executablePath(), AWIKI_CHROMIUM_SANDBOX: "off" },
    cwd: "/",
  });
  server = await startServer(config, {});
  app = config.publicUrl;
  await request.post(`${app}/api/v1/auth/login`, {
    headers: { Origin: app },
    data: { handle: "admin", password: server.bootstrapPassword as string },
  });
  const made = await request.post(`${app}/api/v1/tokens`, {
    headers: { Origin: app },
    data: { name: "e2e" },
  });
  env = {
    PATH: process.env.PATH,
    HOME: dir,
    XDG_CONFIG_HOME: join(dir, "config"),
    XDG_STATE_HOME: join(dir, "state"),
    AWIKI_URL: app,
    AWIKI_TOKEN: ((await made.json()) as { secret: string }).secret,
  };
});

test.afterAll(async () => {
  await server?.close();
  await inside?.close();
  await rm(dir, { recursive: true, force: true });
});

// biome-ignore lint/suspicious/noExplicitAny: JSON output is asserted on, not typed
async function awiki(...args: string[]): Promise<any> {
  const { stdout } = await run(process.execPath, [CLI, ...args, "--json"], { cwd: dir, env });
  return JSON.parse(stdout);
}

/** Pages, size in points, and the text of each page. */
async function readPdf(file: string) {
  const info = (await run("pdfinfo", [join(dir, file)])).stdout;
  const text = (await run("pdftotext", ["-layout", join(dir, file), "-"])).stdout;
  const size = /Page size:\s+([\d.]+) x ([\d.]+)/.exec(info);
  return {
    pages: Number(/Pages:\s+(\d+)/.exec(info)?.[1]),
    width: Math.round(Number(size?.[1])),
    height: Math.round(Number(size?.[2])),
    text: text.split("\f").map((t) => t.trim()),
  };
}

test("awiki pdf gives selectable text and the right pages (v0.4 item 3)", async () => {
  const part = (n: number) =>
    `<section style="break-before:page"><h2>Part ${n}</h2><p>Selectable text ${n}, 选中文字.</p></section>`;
  await writeFile(
    join(dir, "report.html"),
    `<h1>Report</h1><p id="js"></p><pre class="mermaid">flowchart LR\n  A[Start] --> B[Finish]</pre>
     ${[2, 3].map(part).join("")}
     <script>document.querySelector("#js").textContent = "written by a script";</script>`,
  );
  await awiki("publish", "report.html");
  const made = await awiki("pdf", "report.html", "--out", "report.pdf");
  expect(made).toMatchObject({ version: { number: 1 }, paper: "a4" });
  const pdf = await readPdf("report.pdf");
  expect(pdf.pages).toBe(3);
  // A4 is 595.28 × 841.89 points; Chromium rounds up to whole ones.
  expect(Math.abs(pdf.width - 595.28)).toBeLessThan(1);
  expect(Math.abs(pdf.height - 841.89)).toBeLessThan(1);
  expect(pdf.text[0]).toContain("Report");
  expect(pdf.text[0]).toContain("written by a script");
  expect(pdf.text[0]).toContain("Finish"); // the diagram is drawn, with real text
  expect(pdf.text[1]).toContain("Selectable text 2");
  expect(pdf.text[2]).toContain("Part 3");

  await awiki("pdf", "report.html", "--landscape", "--paper", "letter", "--out", "wide.pdf");
  expect(await readPdf("wide.pdf")).toMatchObject({ width: 792, height: 612 });
});

test("a deck prints one slide per page", async () => {
  const slides = Array.from(
    { length: 10 },
    (_, i) => `<section class="slide"><h1>Slide ${i + 1}</h1>
      <aside class="notes">Private aside ${i + 1}</aside></section>`,
  ).join("\n");
  await writeFile(
    join(dir, "deck.html"),
    `<style>.slide{min-height:100vh;padding:40px;margin:20px;background:#eef}</style>${slides}`,
  );
  const deck = await awiki("publish", "deck.html");
  expect(deck.page.kind).toBe("slides");
  expect(await awiki("pdf", "deck.html", "--out", "deck.pdf")).toMatchObject({ paper: "slide" });
  const pdf = await readPdf("deck.pdf");
  expect(pdf).toMatchObject({ pages: 10, width: 960, height: 540 });
  for (let i = 0; i < 10; i++) expect(pdf.text[i]).toMatch(new RegExp(`^Slide ${i + 1}$`));
});

test("a page reaches nothing on the server's network while it is printed", async () => {
  await writeFile(
    join(dir, "probe.html"),
    `<h1>Probe</h1><p id="out"></p><img src="${inside.url}/img"><iframe src="${inside.url}/frame"></iframe>
     <iframe src="file:///etc/passwd"></iframe><iframe src="${app}/api/v1/me"></iframe>
     <script>
     const say = (what) => { const p = document.createElement("p"); p.textContent = what; document.body.append(p); };
     for (const [name, url] of Object.entries({ inside: "${inside.url}/fetch", api: "${app}/api/v1/me", file: "file:///etc/passwd" }))
       fetch(url).then((r) => r.text()).then((t) => say(name + " LEAK " + t), () => say(name + " blocked"));
     try { document.cookie; say("cookie LEAK"); } catch { say("cookie blocked"); }
     new WebSocket("${inside.url.replace("http", "ws")}/ws").onerror = () => say("socket blocked");
     navigator.sendBeacon("${inside.url}/beacon", "x");
     </script>`,
  );
  await awiki("publish", "probe.html");
  await awiki("pdf", "probe.html", "--out", "probe.pdf");
  const text = (await readPdf("probe.pdf")).text.join("\n");
  for (const what of ["inside", "api", "file", "cookie", "socket"])
    expect(text).toContain(`${what} blocked`);
  expect(text).not.toMatch(/LEAK|SECRET|root:/);
  expect(inside.hits).toEqual([]);
});

test("pages get covers, and apps get their text", async ({ page }) => {
  await writeFile(join(dir, "cover.html"), "<body style='background:#123456'><h1>Cover</h1>");
  const made = await awiki("publish", "cover.html");
  const id = made.page.id as string;
  await expect
    .poll(async () => (await awiki("get", id)).page.cover, { timeout: 30_000 })
    .toBe(`/api/v1/pages/${id}/cover?version=1`);
  const cover = await page.request.get(`${app}/api/v1/pages/${id}/cover`, {
    headers: { Authorization: `Bearer ${env.AWIKI_TOKEN}` },
  });
  expect(cover.headers()["content-type"]).toBe("image/jpeg");
  const size = await page.evaluate(
    async (b64) => {
      const img = new Image();
      img.src = `data:image/jpeg;base64,${b64}`;
      await img.decode();
      return [img.naturalWidth, img.naturalHeight];
    },
    (await cover.body()).toString("base64"),
  );
  expect(size).toEqual([1200, 630]);

  await mkdir(join(dir, "tool"));
  await writeFile(
    join(dir, "tool/index.html"),
    '<title>Tool</title><div id="root"></div><script type="module" src="./main.js"></script>',
  );
  await writeFile(
    join(dir, "tool/main.js"),
    'document.querySelector("#root").innerHTML = "<h1>Zanzibar</h1><table><tr><th>k</th></tr><tr><td>7</td></tr></table>";',
  );
  await awiki("publish", "./tool", "--app");
  await expect
    .poll(async () => (await awiki("read", "./tool")).markdown?.text ?? "", { timeout: 30_000 })
    .toContain("# Zanzibar");
  await expect
    .poll(async () => JSON.stringify(await awiki("search", "zanzibar")), { timeout: 30_000 })
    .toContain("Tool");
});

test("agents see what a comment on an image or an element is about (D48)", async ({ page }) => {
  // A real picture: 800×400, red on the left and blue on the right, shown at half its size.
  const png = await page.evaluate(() => {
    const c = document.createElement("canvas");
    [c.width, c.height] = [800, 400];
    const g = c.getContext("2d") as CanvasRenderingContext2D;
    g.fillStyle = "rgb(255,0,0)";
    g.fillRect(0, 0, 400, 400);
    g.fillStyle = "rgb(0,0,255)";
    g.fillRect(400, 0, 400, 400);
    return c.toDataURL("image/png").split(",")[1] as string;
  });
  await writeFile(join(dir, "chart.png"), Buffer.from(png, "base64"));
  const asset = await awiki("asset", "put", "chart.png");
  await writeFile(
    join(dir, "chart.html"),
    `<title>Chart</title><body style="background:#fff"><div style="height:3000px"></div>
     <img src="${asset.url}" width="400"><p id="note" style="background:rgb(0,128,0)">Note</p>`,
  );
  const made = await awiki("publish", "chart.html");
  const comment = async (anchor: unknown) => {
    const res = await page.request.post(`${app}/api/v1/pages/${made.page.id}/comments`, {
      headers: { Authorization: `Bearer ${env.AWIKI_TOKEN}` },
      data: { body: "Look here", anchor },
    });
    return ((await res.json()) as { id: string }).id;
  };
  const area = await comment({
    type: "image",
    src: asset.url,
    rect: { x: 0.5, y: 0, w: 0.5, h: 1 },
  });
  const note = await comment({ type: "element", css: "#note", tag: "p", text: "Note" });

  const { items } = await awiki("comments", "chart.html", "--images", "pics");
  const look = async (id: string) => {
    const picture = items.find((i: { id: string }) => i.id === id).picture;
    expect(picture.part).toBe("anchor");
    const b64 = (await readFile(picture.file)).toString("base64");
    return page.evaluate(async (data) => {
      const img = new Image();
      img.src = `data:image/png;base64,${data}`;
      await img.decode();
      const c = document.createElement("canvas");
      [c.width, c.height] = [img.naturalWidth, img.naturalHeight];
      const g = c.getContext("2d") as CanvasRenderingContext2D;
      g.drawImage(img, 0, 0);
      const at = [...g.getImageData(c.width / 2, c.height / 2, 1, 1).data].slice(0, 3);
      return { width: c.width, height: c.height, at };
    }, b64);
  };
  // 200×200 on the page with a margin of 12, at the image's own two pixels to one.
  expect(await look(area)).toEqual({ width: 448, height: 448, at: [0, 0, 255] });
  expect((await look(note)).at[1]).toBeGreaterThan(100);
});

test("the reader's side: covers in the list, the PDF and files menu, an app that didn't start", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const shot = async (name: string) => {
    if (process.env.AWIKI_E2E_SHOTS)
      await page.screenshot({ path: `${process.env.AWIKI_E2E_SHOTS}/${name}.png` });
  };
  await page.request.post(`${app}/api/v1/auth/login`, {
    headers: { Origin: app },
    data: { handle: "admin", password: server.bootstrapPassword as string },
  });
  await writeFile(
    join(dir, "dot.svg"),
    '<svg xmlns="http://www.w3.org/2000/svg" width="90" height="60"><circle cx="45" cy="30" r="25" fill="#0969da"/></svg>',
  );
  await writeFile(join(dir, "menu.html"), "<title>Menu page</title><h1>Menu page</h1><p>Text.</p>");
  const made = await awiki("publish", "menu.html");
  const id = made.page.id as string;
  await awiki("asset", "put", "dot.svg", "--page", id);

  // The list, then the grid, both with the picture the server took.
  await page.goto(`${app}/`);
  const row = page.locator("tbody tr", { hasText: "Menu page" });
  await expect
    .poll(
      async () => {
        await page.reload();
        await expect(row).toBeVisible();
        const img = row.locator(".cover img");
        if ((await img.count()) === 0) return 0;
        return img.evaluate((el: HTMLImageElement) =>
          el.decode().then(
            () => el.naturalWidth,
            () => 0,
          ),
        );
      },
      { timeout: 30_000 },
    )
    .toBe(1200);
  await shot("home-list");
  await page.getByRole("button", { name: "Grid" }).click();
  const card = page.locator(".page-grid li", { hasText: "Menu page" });
  await expect(card.locator("img")).toBeVisible();
  await shot("home-grid");
  await page.reload();
  await expect(card).toBeVisible(); // remembered
  // A click anywhere on the picture opens the page.
  await card.locator(".cover").click({ force: true });
  await expect(page).toHaveURL(new RegExp(`/p/${id}`));

  await page.getByRole("button", { name: "More" }).click();
  await page.getByRole("button", { name: "Files" }).click();
  const file = page.locator(".files li");
  await expect(file).toContainText("dot.svg");
  await expect(file).toContainText("not used");
  await shot("menu-files");
  await file.getByRole("button", { name: "Delete dot.svg" }).click();
  await file.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(file).toHaveCount(0);
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "More" }).click();
  await page.getByRole("button", { name: "Save as PDF" }).click();
  await page.getByRole("button", { name: "Letter" }).click();
  await page.getByRole("button", { name: "Make PDF" }).click();
  const link = page.getByRole("link", { name: "Download" });
  await expect(link).toBeVisible({ timeout: 30_000 });
  await shot("menu-pdf");
  const download = page.waitForEvent("download");
  await link.click();
  await (await download).saveAs(join(dir, "menu.pdf"));
  expect(await readPdf("menu.pdf")).toMatchObject({ pages: 1, width: 612, height: 792 });

  await mkdir(join(dir, "broken"));
  await writeFile(
    join(dir, "broken/index.html"),
    '<title>Broken</title><div id="root"></div><script type="module" src="./main.js"></script>',
  );
  await writeFile(join(dir, "broken/main.js"), "start();");
  const broken = await awiki("publish", "./broken", "--app");
  await page.goto(`${app}/p/${broken.page.id}`);
  const state = page.locator(".awiki-app-state");
  await expect(state).toContainText("This app didn't start");
  await expect(state).toContainText("main.js: ");
  await expect(state).toContainText("start is not defined");
  await shot("app-broken");
  await state.getByRole("button", { name: "Tell the author's agent" }).click();
  await expect(state).toContainText("Told the author's agent");
  const { items } = await awiki("comments", "./broken");
  expect(JSON.stringify(items)).toContain("start is not defined");
});
