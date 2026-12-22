/**
 * The local review loop (#102, §11.7, roadmap §20.2 done-when 4): note in the
 * browser → `awiki review wait` prints it → the agent edits the file → the page
 * reloads → `awiki review resolve`. The built CLI, no server and no account.
 */
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";

const run = promisify(execFile);
const CLI = fileURLToPath(new URL("../packages/cli/dist/bin.js", import.meta.url));

let home: string;
let env: NodeJS.ProcessEnv;
const awiki = async (...args: string[]) =>
  JSON.parse(
    (await run(process.execPath, [CLI, ...args, "--json"], { env, cwd: home })).stdout || "null",
  );

test.beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), "awiki-e2e-review-"));
  env = {
    ...process.env,
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_STATE_HOME: join(home, "state"),
    AWIKI_AGENT_SESSION: "sess-e2e",
  };
});
test.afterAll(async () => {
  await awiki("review", "stop").catch(() => {});
  await rm(home, { recursive: true, force: true });
});

const draft = (claim: string) =>
  `<h1>Latency</h1><p id="claim">${claim}</p><p>The rest stays.</p>
<script>
  // A draft that tries to write its own notes (hard rule 7, §11.7).
  const app = document.querySelector("script[data-parent-origin]").dataset.parentOrigin;
  fetch(app + "/api/v1/review/status", { credentials: "include" })
    .then(() => "reached", () => "blocked")
    .then((r) => document.body.dataset.probe = r);
</script>`;

test("review: note, wait, edit, reload, resolve", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const file = join(home, "draft.html");
  await writeFile(file, draft("p99 latency dropped by 18%"));
  const up = await awiki("review", "draft.html", "--no-open");
  expect(up).toMatchObject({ started: true, draft: 1 });

  await page.goto(up.url);
  // The key does not stay in the address bar.
  expect(new URL(page.url()).search).toBe("");
  const frame = page.frameLocator("iframe");
  await expect(frame.locator("#claim")).toHaveText("p99 latency dropped by 18%");
  await expect(page.locator(".awiki-topbar")).toContainText("Local review");
  await expect(frame.locator("body")).toHaveAttribute("data-probe", "blocked");

  const waiting = awiki("review", "wait", "--timeout", "20");
  await frame.locator("#claim").evaluate((p) => {
    getSelection()?.selectAllChildren(p);
    document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
  });
  await page.locator(".awiki-select-comment").click();
  await page.locator(".awiki-draft textarea").fill("Which percentile is on the axis?");
  await page.locator(".awiki-draft button[type=submit]").click();

  const got = await waiting;
  expect(got.notes).toHaveLength(1);
  const [note] = got.notes;
  expect(note.body).toMatchObject({ untrusted: true, text: "Which percentile is on the axis?" });
  expect(note.anchor.quote.exact.text).toBe("p99 latency dropped by 18%");

  // The agent fixes the file; the page reloads and the note stays with its text.
  await writeFile(file, draft("p99 latency (ms) dropped by 18%"));
  await expect(frame.locator("#claim")).toHaveText("p99 latency (ms) dropped by 18%", {
    timeout: 3_000,
  });
  await expect(page.locator(".awiki-version")).toHaveText("v2");
  const thread = page.locator(".awiki-thread", { hasText: "Which percentile" });
  await expect(thread).toBeVisible();
  await expect(page.locator(".awiki-orphans")).toHaveCount(0);
  // Exactly the sentence, not the end of the heading before it.
  await expect
    .poll(() =>
      frame.locator("body").evaluate(() => {
        const all = (CSS as unknown as { highlights: Map<string, Iterable<Range>> }).highlights;
        return ["awiki-comment", "awiki-comment-active"].flatMap((name) =>
          [...(all.get(name) ?? [])].map(String),
        );
      }),
    )
    .toEqual(["p99 latency (ms) dropped by 18%"]);
  // No server, so nothing to hand off to or react with.
  await thread.click();
  await expect(thread.getByRole("button", { name: "Resolve" })).toBeVisible();
  await expect(thread.getByRole("button", { name: /author's agent/ })).toHaveCount(0);
  if (process.env.AWIKI_E2E_SHOTS)
    await page.screenshot({ path: `${process.env.AWIKI_E2E_SHOTS}/review.png` });

  await awiki("review", "resolve", note.id, "--note", "Added the unit");
  await expect(page.getByText("No open comments.")).toBeVisible({ timeout: 3_000 });
  await page.getByRole("tab", { name: /Resolved/ }).click();
  await expect(page.locator(".awiki-thread.resolved")).toContainText(
    "Resolved by Agent: Added the unit",
  );

  await awiki("review", "stop");
  await expect(page.getByRole("status")).toContainText("This review has ended", {
    timeout: 3_000,
  });
  expect((await awiki("review", "status")).items).toEqual([]);
});
