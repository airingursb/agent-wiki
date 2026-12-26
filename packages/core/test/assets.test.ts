import { describe, expect, it } from "vitest";
import { assetRefs, inlineImages, relativeAssetUrls } from "../src/index.js";

const A = "ast_aaaaaaaaaaaa";
const B = "ast_bbbbbbbbbbbb";

describe("assetRefs", () => {
  it("lists each asset once, wherever the body names it", () => {
    const body = `<img src="/assets/${B}"><style>a{background:url(/assets/${A})}</style><img src='/assets/${B}'>`;
    expect(assetRefs(body)).toEqual([B, A]);
    expect(assetRefs(`![chart](/assets/${A})`)).toEqual([A]);
  });

  it("ignores what isn't an asset id", () => {
    expect(assetRefs(`/assets/app.js /assets/${A}x /assets/ast_iiiiiiiiiiii /assets/`)).toEqual([]);
    expect(assetRefs(`/assets/${A}`)).toEqual([A]);
  });
});

describe("relativeAssetUrls", () => {
  it.each([
    [`<img src="/assets/${A}">`, `<img src="assets/${A}">`],
    [`<img src=/assets/${A}>`, `<img src=assets/${A}>`],
    [`url(/assets/${A})`, `url(assets/${A})`],
    [`url('/assets/${A}')`, `url('assets/${A}')`],
    [`srcset="/assets/${A} 1x, /assets/${B} 2x"`, `srcset="assets/${A} 1x, assets/${B} 2x"`],
    [`srcset="/assets/${A} 640w,/assets/${B} 1.5x"`, `srcset="assets/${A} 640w,assets/${B} 1.5x"`],
    [`fetch("/assets/${A}")`, `fetch("assets/${A}")`],
  ])("%s", (html, want) => {
    expect(relativeAssetUrls(html)).toBe(want);
  });

  it("keeps prose and other sites' addresses", () => {
    for (const html of [
      `<p>Use /assets/${A} for the logo.</p>`,
      `<img src="https://example.com/assets/${A}">`,
      `<img src="/assets/logo.png">`,
    ]) {
      expect(relativeAssetUrls(html)).toBe(html);
    }
  });
});

describe("inlineImages", () => {
  const big = "A".repeat(400);
  const find = (html: string) => inlineImages(html, 100).map((i) => html.slice(i.start, i.end));
  const uri = `data:image/png;base64,${big}`;

  it("finds large images in src, poster, href and url()", () => {
    expect(find(`<img alt="x" src="${uri}">`)).toEqual([uri]);
    expect(find(`<img src='${uri}'>`)).toEqual([uri]);
    expect(find(`<img src=${uri}>`)).toEqual([uri]);
    expect(find(`<video poster="${uri}">`)).toEqual([uri]);
    expect(find(`<image xlink:href="${uri}"/>`)).toEqual([uri]);
    expect(
      find(`<style>a{background:url(${uri})}b{background:url("${uri}")}</style>`),
    ).toHaveLength(2);
  });

  it("leaves small ones, scripts, text and broken base64 alone", () => {
    expect(find(`<img src="data:image/png;base64,AAAA">`)).toEqual([]);
    expect(find(`<script>i.src = "${uri}"</script>`)).toEqual([]);
    expect(find(`<p>${uri}</p>`)).toEqual([]);
    expect(find(`<img src="${uri}%0A">`)).toEqual([]);
    expect(find(`<img src="data:text/html;base64,${big}">`)).toEqual([]);
    expect(find(`<script>1</script><img src="${uri}"><script>2</script>`)).toEqual([uri]);
  });

  it("stays quick on a hostile body", () => {
    const start = performance.now();
    inlineImages('<script>src="data:image/png;base64,'.repeat(100_000), 100);
    inlineImages('src="data:image/png;base64,'.repeat(100_000), 100);
    relativeAssetUrls(`/assets/${A} `.repeat(100_000));
    expect(performance.now() - start).toBeLessThan(2_000);
  });
});
