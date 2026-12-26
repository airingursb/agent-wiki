#!/usr/bin/env node
/**
 * Speaks enough of the DevTools protocol over the pipe for tests to run the
 * jobs without a browser. A "page" is the text it fetched; addresses in
 * `src="…"` are asked for too. Behaviour is chosen by words in the page:
 * HANG never loads, CRASH ends the process.
 */
import { Socket } from "node:net";

if (process.env.AWIKI_DATABASE_URL || process.env.AWIKI_TOKEN) process.exit(9); // must not leak in
const to = new Socket({ fd: 4 });
const send = (m) => to.write(`${JSON.stringify(m)}\0`);
const pages = new Map();
const paused = new Map();
let n = 0;

function ask(sessionId, url, done) {
  const requestId = `r${++n}`;
  paused.set(requestId, done);
  send({
    sessionId,
    method: "Fetch.requestPaused",
    params: { requestId, request: { url, method: "GET", headers: { Accept: "text/html" } } },
  });
}

function load(sessionId, url) {
  const page = { url, text: "", got: [], style: "" };
  pages.set(sessionId, page);
  ask(sessionId, url, (r) => {
    if (r.responseCode === 302) {
      const to = r.responseHeaders.find((h) => h.name.toLowerCase() === "location").value;
      return load(sessionId, new URL(to, url).href);
    }
    page.csp = r.responseHeaders?.find(
      (h) => h.name.toLowerCase() === "content-security-policy",
    )?.value;
    page.text = Buffer.from(r.body ?? "", "base64").toString("utf8");
    if (page.text.includes("CRASH")) process.exit(3);
    if (page.text.includes("HANG")) return;
    const urls = [...page.text.matchAll(/src="([^"]+)"/g)].map((m) => new URL(m[1], url).href);
    let left = urls.length;
    const fired = () => send({ sessionId, method: "Page.loadEventFired", params: {} });
    if (left === 0) return fired();
    for (const u of urls)
      ask(sessionId, u, (res) => {
        page.got.push([u, res.responseCode ?? res.errorReason]);
        if (--left === 0) fired();
      });
  });
}

const b64 = (s) => Buffer.from(s).toString("base64");
function answer({ method, params, sessionId }) {
  const page = pages.get(sessionId);
  switch (method) {
    case "Target.createBrowserContext":
      return { browserContextId: `c${++n}` };
    case "Target.createTarget":
      return { targetId: `t${++n}` };
    case "Target.attachToTarget":
      return { sessionId: `s${++n}` };
    case "Page.navigate":
      setImmediate(() => load(sessionId, params.url));
      return { frameId: "f" };
    case "Page.getFrameTree":
      return { frameTree: { frame: { id: "f" } } };
    case "Page.createIsolatedWorld":
      return { executionContextId: 1 };
    case "Runtime.evaluate": {
      const css = /textContent = ("(?:[^"\\]|\\.)*")/.exec(params.expression);
      if (css) page.style = JSON.parse(css[1]);
      if (params.expression.includes("getBoundingClientRect")) {
        page.anchor = JSON.parse(
          params.expression.slice(params.expression.lastIndexOf(")({") + 2, -1),
        );
        const lost = page.anchor.css === "#lost";
        return {
          result: { value: lost ? null : { x: 100, y: 2000, width: 300, height: 50, density: 2 } },
        };
      }
      const html = params.expression.includes("outerHTML");
      return {
        result: {
          value: html
            ? `<html><head><title>App</title></head><body><h1>Drawn by the app</h1><p>zanzibar</p></body></html>`
            : 1,
        },
      };
    }
    case "Page.printToPDF":
      return {
        data: b64(`%PDF-fake ${JSON.stringify({ ...page, params, args: process.argv.slice(2) })}`),
      };
    case "Page.captureScreenshot":
      if (params.format === "png")
        return { data: b64(JSON.stringify({ anchor: page.anchor, clip: params.clip })) };
      return {
        data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, params.clip.width & 255]).toString("base64"),
      };
    case "Fetch.fulfillRequest":
    case "Fetch.failRequest": {
      const done = paused.get(params.requestId);
      paused.delete(params.requestId);
      setImmediate(() => done(params));
      return {};
    }
    case "Browser.close":
      setImmediate(() => process.exit(0));
      return {};
    default:
      return {};
  }
}

let rest = "";
const from = new Socket({ fd: 3 }).setEncoding("utf8");
from.on("data", (chunk) => {
  const parts = (rest + chunk).split("\0");
  rest = parts.pop();
  for (const p of parts) {
    const m = JSON.parse(p);
    send({ id: m.id, sessionId: m.sessionId, result: answer(m) });
  }
});
from.on("end", () => process.exit(0));
