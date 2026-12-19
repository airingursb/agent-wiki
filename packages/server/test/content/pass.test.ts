import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  checkOrigins,
  contentCsp,
  injectBridge,
  type Pass,
  signPass,
  signUnlock,
  verifyPass,
  verifyUnlock,
} from "../../src/index.js";

const KEY = randomBytes(32);
const NOW = 1_766_000_000_000;
const PASS: Pass = { v: "v_aaaaaaaaaaaa", p: "pg_bbbbbbbbbbbb", u: null, exp: NOW + 600_000 };

function flip(s: string, i: number): string {
  const c = s[i] === "A" ? "B" : "A";
  return s.slice(0, i) + c + s.slice(i + 1);
}

describe("passes", () => {
  const token = signPass(KEY, PASS);

  it("round-trips", () => {
    expect(token).toMatch(/^[\w-]+\.[\w-]{43}$/);
    expect(verifyPass(KEY, token, NOW)).toEqual(PASS);
    expect(verifyPass(KEY, signPass(KEY, { ...PASS, u: "usr_cccccccccccc" }), NOW)?.u).toBe(
      "usr_cccccccccccc",
    );
  });

  it.each([
    ["expired at exp", () => verifyPass(KEY, token, PASS.exp)],
    ["expired after exp", () => verifyPass(KEY, token, PASS.exp + 1)],
    ["other key", () => verifyPass(randomBytes(32), token, NOW)],
    ["payload tampered", () => verifyPass(KEY, flip(token, 3), NOW)],
    ["signature tampered", () => verifyPass(KEY, flip(token, token.length - 5), NOW)],
    ["no dot", () => verifyPass(KEY, token.replace(".", ""), NOW)],
    ["empty", () => verifyPass(KEY, "", NOW)],
    ["junk", () => verifyPass(KEY, "a.b", NOW)],
    [
      "unlock token used as pass",
      () => verifyPass(KEY, signUnlock(KEY, { p: PASS.p, f: "fp", exp: PASS.exp }), NOW),
    ],
    [
      "re-signed with another version, old signature",
      () => {
        const other = signPass(KEY, { ...PASS, v: "v_dddddddddddd" });
        return verifyPass(KEY, `${other.split(".")[0]}.${token.split(".")[1]}`, NOW);
      },
    ],
    [
      "non-JSON payload with valid mac",
      () => {
        const payload = Buffer.from("not json").toString("base64url");
        const sig = token.split(".")[1];
        return verifyPass(KEY, `${payload}.${sig}`, NOW);
      },
    ],
  ])("rejects: %s", (_name, run) => {
    expect(run()).toBeNull();
  });

  it("keeps unlock tokens and passes apart", () => {
    const unlock = signUnlock(KEY, { p: PASS.p, f: "fp", exp: PASS.exp });
    expect(verifyUnlock(KEY, unlock, NOW)).toEqual({ p: PASS.p, f: "fp", exp: PASS.exp });
    expect(verifyUnlock(KEY, token, NOW)).toBeNull();
    expect(verifyUnlock(KEY, unlock, PASS.exp)).toBeNull();
  });
});

describe("injectBridge", () => {
  const tag = '<script src="/bridge.js" data-parent-origin="http://localhost:7420"></script>';
  it.each([
    [
      "<!doctype html><html><head><title>x</title></head><body>b</body></html>",
      `<!doctype html><html><head>${tag}<title>x</title></head><body>b</body></html>`,
    ],
    [
      '<HTML lang="en"><HEAD data-x="1"><meta charset=utf-8></HEAD>',
      `<HTML lang="en"><HEAD data-x="1">${tag}<meta charset=utf-8></HEAD>`,
    ],
    ["<html><body>no head</body></html>", `<html><head>${tag}</head><body>no head</body></html>`],
    ["<p>fragment</p>", `${tag}<p>fragment</p>`],
    ["<header>not a head</header>", `${tag}<header>not a head</header>`],
  ])("%s", (input, output) => {
    expect(injectBridge(input, "http://localhost:7420")).toBe(output);
  });
});

describe("contentCsp", () => {
  it("follows §16.2 and drops https: for content.external = none (D9)", () => {
    const csp = contentCsp("https://wiki.example.com");
    expect(csp).toContain("frame-ancestors https://wiki.example.com");
    expect(csp).toContain("form-action 'none'");
    expect(csp).toContain("script-src 'self' 'unsafe-inline' 'unsafe-eval' https:");
    expect(contentCsp("https://wiki.example.com", "none")).not.toContain("https:;");
    expect(contentCsp("https://wiki.example.com", "none")).not.toMatch(/ https:(;|$)/);
  });
});

describe("checkOrigins", () => {
  it.each([
    ["http://localhost:7420", "http://127.0.0.1:7421", 0],
    ["https://wiki.example.com", "https://wiki-content.example.net", 0],
    ["https://wiki.example.com", "https://content.example.com", 1],
    ["https://wiki.example.com", "https://wiki.example.com", 1],
    ["http://localhost:7420", "http://localhost:7420", 1],
    ["https://wiki.example.com", "http://wiki-content.example.net", 1],
    ["http://wiki.lan", "http://content.wiki.lan", 0],
  ])("%s + %s → %i warnings", (publicUrl, contentUrl, n) => {
    expect(checkOrigins({ publicUrl, contentUrl })).toHaveLength(n);
  });
});
