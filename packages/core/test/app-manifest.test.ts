import { describe, expect, it } from "vitest";
import {
  APP_MAX_FILES,
  appFileMime,
  appManifestText,
  isAppPath,
  parseAppManifest,
  readAppManifest,
  relativeAppUrls,
  usesRootUrls,
} from "../src/index.js";

const A = "a".repeat(64);
const B = "b".repeat(64);
const file = (sha256: string) => ({ sha256 });

describe("app manifests (§14.4)", () => {
  it("accepts a build and sorts its files", () => {
    const m = parseAppManifest({
      entry: "index.html",
      files: { "index.html": file(A), "assets/app.js": file(B) },
    });
    expect(m).toMatchObject({ entry: "index.html", spa: false });
    expect(Object.keys(m.files)).toEqual(["assets/app.js", "index.html"]);
  });

  it.each([
    ["", false],
    ["index.html", true],
    ["a/b/c.js", true],
    ["名前/図.png", true],
    ["/index.html", false],
    ["a//b.js", false],
    ["a/./b.js", false],
    ["../secret", false],
    ["a/../../b", false],
    ["a\\b.js", false],
    ["a\nb.js", false],
    ["a/", false],
    ["x".repeat(513), false],
  ])("path %j → %s", (path, ok) => expect(isAppPath(path)).toBe(ok));

  it.each([
    [null, "invalid"],
    [{ entry: "index.html" }, "invalid"],
    [{ entry: "index.html", files: {} }, "empty"],
    [{ entry: "a.html", files: { "index.html": file(A) } }, "entry"],
    [{ entry: "app.js", files: { "app.js": file(A) } }, "entry"],
    [{ entry: "__proto__", files: { "index.html": file(A) } }, "entry"],
    [{ entry: "index.html", files: { "index.html": file("A".repeat(64)) } }, "invalid"],
    [{ entry: "index.html", files: { "index.html": A } }, "invalid"],
    [{ entry: "index.html", spa: 1, files: { "index.html": file(A) } }, "invalid"],
    [{ entry: "index.html", files: { "index.html": file(A), "../x": file(A) } }, "path"],
  ])("refuses %j", (value, reason) => {
    expect(() => parseAppManifest(value)).toThrow(
      expect.objectContaining({
        code: "invalid_argument",
        details: { field: "manifest", reason },
      }),
    );
  });

  it("refuses too many files", () => {
    const files = Object.fromEntries(
      Array.from({ length: APP_MAX_FILES + 1 }, (_, i) => [`${i}.html`, file(A)]),
    );
    expect(() => parseAppManifest({ entry: "0.html", files })).toThrow(
      expect.objectContaining({ code: "payload_too_large" }),
    );
  });

  it("writes one canonical text and reads it back", () => {
    const f = (sha256: string, mime: string) => ({ sha256, size: 1, mime });
    const one = appManifestText({
      entry: "index.html",
      spa: true,
      files: { "index.html": f(A, "text/html"), "b.js": f(B, "text/javascript") },
    });
    const two = appManifestText({
      files: { "b.js": f(B, "text/javascript"), "index.html": f(A, "text/html") },
      spa: true,
      entry: "index.html",
    });
    expect(one).toBe(two);
    expect(one.split("\n").filter((l) => l.includes("sha256"))).toHaveLength(2);
    const m = readAppManifest(one);
    expect(m.files["b.js"]).toEqual(f(B, "text/javascript"));
    expect(m.files.constructor).toBeUndefined();
  });

  it("names types by extension", () => {
    expect(appFileMime("assets/app.3f.JS")).toBe("text/javascript");
    expect(appFileMime("a.wasm")).toBe("application/wasm");
    expect(appFileMime("LICENSE")).toBe("application/octet-stream");
    expect(appFileMime("x.constructor")).toBe("application/octet-stream");
  });
});

describe("addresses from the root", () => {
  const files = {
    "index.html": 1,
    "assets/app.js": 1,
    "assets/app.css": 1,
    "img/a b.png": 1,
    "favicon.ico": 1,
  };
  it("become relative in HTML when they name a file of the app", () => {
    const html = `<link rel="icon" href="/favicon.ico"><script type="module" crossorigin src="/assets/app.js?v=1"></script>
<img src='/img/a%20b.png'><a href="/settings">Settings</a><a href="//cdn.example/x.js">x</a>
<a href="https://example.com/assets/app.js">y</a><div style="background:url(/img/a%20b.png)"></div>`;
    expect(relativeAppUrls(html, "html", "index.html", files)).toBe(
      html
        .replace('"/favicon.ico', '"favicon.ico')
        .replace('"/assets/app.js?v=1', '"assets/app.js?v=1')
        .replace("'/img/", "'img/")
        .replace("url(/img", "url(img"),
    );
    expect(usesRootUrls(html, files)).toBe(true);
    expect(usesRootUrls('<script src="./assets/app.js"></script>', files)).toBe(false);
  });

  it("are relative to the file they are in", () => {
    expect(relativeAppUrls("a{b:url(/img/a%20b.png)}", "css", "assets/app.css", files)).toBe(
      "a{b:url(../img/a%20b.png)}",
    );
    expect(relativeAppUrls('@import "/assets/app.css";', "css", "assets/x/y.css", files)).toBe(
      '@import "../app.css";',
    );
  });
});
