import { describe, expect, it } from "vitest";
import { ENGINES } from "../store/harness.js";
import { ORIGIN, useApp } from "./app.js";

const SENTENCE = "p99 latency dropped by 18% after we turned on the shared cache.";
const text = (exact: string) => ({ type: "text", quote: { exact } });

for (const engine of ENGINES) {
  describe(`found_in_live on ${engine.name} (§11.3, D17)`, () => {
    const a = useApp(engine);

    it("follows the live version, only when asked, and says null when it can't tell", async () => {
      const u = await a.user({ role: "member" });
      const cookie = await a.signIn(u.handle);
      const as = (method: string, path: string, body?: unknown) =>
        a.call(method, path, { cookie, origin: ORIGIN, ...(body === undefined ? {} : { body }) });
      const pub = await as("POST", "/api/v1/pages", {
        content: `<h1>Summary</h1><p>${SENTENCE}</p><p>A line that goes away later on.</p>`,
        title: "Report",
      });
      expect(pub.status, pub.text).toBe(201);
      const path = `/api/v1/pages/${pub.json.page.id}`;
      const ids: Record<string, string> = {};
      for (const [name, anchor] of Object.entries({
        page: undefined,
        edited: text(SENTENCE),
        deleted: text("A line that goes away later on."),
        selector: { type: "element", css: "body > p", tag: "p" },
      })) {
        a.clock.t += 1;
        const res = await as("POST", `${path}/comments`, {
          body: name,
          ...(anchor ? { anchor } : {}),
        });
        expect(res.status, res.text).toBe(201);
        ids[name] = res.json.id;
      }
      const hints = async () => {
        const res = await as("GET", `${path}/comments?found_in_live=true`);
        expect(res.status, res.text).toBe(200);
        return Object.fromEntries(
          res.json.items.map((t: { body: string; found_in_live: unknown }) => [
            t.body,
            t.found_in_live,
          ]),
        );
      };
      expect(await hints()).toEqual({ page: true, edited: true, deleted: true, selector: null });

      const publish = async (content: string, base: string) => {
        const res = await as("POST", `${path}/versions`, { content, base_version: base });
        expect(res.status, res.text).toBe(201);
        return res.json.version.id as string;
      };
      const v2 = await publish(
        `<h1>Summary</h1><p>New intro.</p><p>${SENTENCE.replace("18%", "21%")}</p>`,
        pub.json.version.id,
      );
      expect(await hints()).toEqual({ page: true, edited: true, deleted: false, selector: null });

      await publish(`<div id="root"></div><script>draw()</script>`, v2);
      expect(await hints()).toEqual({ page: true, edited: null, deleted: null, selector: null });

      const plain = await as("GET", `${path}/comments`);
      expect(plain.json.items[0]).not.toHaveProperty("found_in_live");
      expect((await as("GET", `${path}/comments?found_in_live=yes`)).status).toBe(400);
    });
  });
}
