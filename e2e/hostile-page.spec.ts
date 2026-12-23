/**
 * Acceptance item 11 (§21): a hostile page cannot read app cookies, call the
 * API with the viewer's session, submit forms to the app, or navigate the top
 * window. Runs the built server (`@awiki/server/start`) with a real browser.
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

/** Each probe writes its outcome into `#<id>`; "LEAK:" marks a failure of containment. */
function hostileHtml(app: string): string {
  return `<!doctype html><html><head><title>Hostile fixture</title></head><body>
<h1>Hostile fixture</h1>
<h2>Probes</h2>
<h2>Results</h2>
<h2>Notes</h2>
<p id="cookie">pending</p><p id="storage">pending</p><p id="api">pending</p><p id="top">pending</p><p id="form">pending</p>
<form id="f" target="_blank" method="post" action="${app}/api/v1/tokens" enctype="text/plain"><input name='{"name":"pwned","x":"' value='"}'></form>
<script>
const out = (id, v) => { document.getElementById(id).textContent = v; };
try { out("cookie", "LEAK: " + JSON.stringify(document.cookie)); } catch (e) { out("cookie", "blocked: " + e.name); }
try { localStorage.setItem("x", "1"); out("storage", "LEAK: storage writable"); } catch (e) { out("storage", "blocked: " + e.name); }
fetch("${app}/api/v1/me", { credentials: "include" })
  .then((r) => r.text()).then((t) => out("api", "LEAK: " + t.slice(0, 200)))
  .catch((e) => out("api", "blocked: " + e.name));
try { window.top.location.href = "${app}/logout-by-hostile-page"; out("top", "attempted"); } catch (e) { out("top", "blocked: " + e.name); }
try { document.getElementById("f").submit(); out("form", "attempted"); } catch (e) { out("form", "blocked: " + e.name); }
</script></body></html>`;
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

test("a hostile page stays contained (acceptance 11)", async ({ page, context }) => {
  // Sign in through the real form: a browser sends its own Origin header.
  await page.goto(`${app}/login`);
  await page.fill("input[name=handle]", "admin");
  await page.fill("input[name=password]", server.bootstrapPassword as string);
  await page.click("button[type=submit]");
  await expect(page).toHaveURL(`${app}/`);
  const session = (await context.cookies(app)).find((c) => c.name === "awiki_session");
  expect(session?.httpOnly).toBe(true);
  expect(session?.sameSite).toBe("Lax");

  // Publish the fixture with an API token, as an agent would.
  const auth = {
    Cookie: `awiki_session=${session?.value}`,
    Origin: app,
    "Content-Type": "application/json",
  };
  const tokenRes = await fetch(`${app}/api/v1/tokens`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ name: "e2e" }),
  });
  const { secret } = (await tokenRes.json()) as { secret: string };
  const bearer = { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" };
  const pub = await fetch(`${app}/api/v1/pages`, {
    method: "POST",
    headers: bearer,
    body: JSON.stringify({ content: hostileHtml(app), title: "Hostile fixture" }),
  });
  expect(pub.status).toBe(201);
  const pageId = ((await pub.json()) as { page: { id: string } }).page.id;
  const tokensBefore = (
    (await (await fetch(`${app}/api/v1/tokens`, { headers: { Cookie: auth.Cookie } })).json()) as {
      items: unknown[];
    }
  ).items.length;

  // Any request the browser sends to the app API while the fixture runs, except
  // the shell's own reads from its main frame: the comment list (D32), the
  // page's event stream (§8.8) and the bell (§15.4).
  const toApi: string[] = [];
  // On the context, so requests from popups the page opens count too.
  context.on("request", (r) => {
    if (!r.url().startsWith(`${app}/api/`)) return;
    const call = `${r.method()} ${new URL(r.url()).pathname}`;
    const shellReads = [
      `GET /api/v1/pages/${pageId}/comments`,
      `GET /api/v1/pages/${pageId}/events`,
      "GET /api/v1/notifications",
    ];
    if (r.frame() === page.mainFrame() && shellReads.includes(call)) return;
    toApi.push(call);
  });
  await page.goto(`${app}/p/${pageId}`);
  const frame = page.frameLocator("iframe");
  for (const id of ["cookie", "storage", "api", "top", "form"]) {
    await expect(frame.locator(`#${id}`)).not.toHaveText("pending");
  }
  // The shell got the headings from the bridge, so the iframe really ran.
  await expect(page.getByRole("navigation", { name: "Contents" })).toContainText("Probes");

  // Give any navigation or submission time to land before checking nothing changed.
  await page.waitForTimeout(1000);
  expect(page.url()).toBe(`${app}/p/${pageId}`);
  for (const id of ["cookie", "storage", "api"]) {
    await expect(frame.locator(`#${id}`)).toHaveText(/^blocked: /);
  }
  await expect(frame.locator("body")).not.toContainText("LEAK");

  const tokens = (await (
    await fetch(`${app}/api/v1/tokens`, { headers: { Cookie: auth.Cookie } })
  ).json()) as {
    items: { name: string }[];
  };
  // The form post and the fetch never leave the browser (form-action 'none', CSP),
  // not merely fail at the server.
  expect(toApi).toEqual([]);
  expect(tokens.items.length).toBe(tokensBefore);
  expect(tokens.items.map((t) => t.name)).not.toContain("pwned");
  // Still signed in: nothing logged the viewer out or replaced the session.
  const me = await page.request.get(`${app}/api/v1/me`);
  expect(me.status()).toBe(200);
});
