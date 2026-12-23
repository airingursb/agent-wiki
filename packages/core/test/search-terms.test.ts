import { describe, expect, it } from "vitest";
import {
  fts5Query,
  indexTerms,
  queryTerms,
  searchSnippet,
  searchTokens,
  tsQuery,
} from "../src/index.js";

const marked = (text: string, query: string, max?: number) => {
  const s = searchSnippet(text, queryTerms(query), max);
  let out = "";
  let at = 0;
  for (const [a, b] of s.highlights) {
    out += `${s.text.slice(at, a)}[${s.text.slice(a, b)}]`;
    at = b;
  }
  return out + s.text.slice(at);
};

describe("search tokens", () => {
  it("folds case, accents and full-width forms", () => {
    expect(indexTerms("Latency CAFÉ Ｑ４ naïve")).toBe("wlatency wcafe wq4 wnaive");
    expect(indexTerms("cafe\u0301")).toBe("wcafe");
  });

  it("is ASCII for every script", () => {
    expect(indexTerms("Задержка 延迟 ひらがな カード 지연 ความ 𠮷野 ß")).toMatch(/^[a-z0-9 ]+$/);
  });

  it("splits CJK runs into pairs and the last character", () => {
    expect([...searchTokens("延迟报告")].map((t) => [t.start, t.end])).toEqual([
      [0, 2],
      [1, 3],
      [2, 4],
      [3, 4],
    ]);
    expect(indexTerms("Q4报告").split(" ")).toHaveLength(3);
  });

  it("keeps offsets right around characters outside the BMP", () => {
    expect([...searchTokens("😀𠮷野 ok")].map((t) => [t.start, t.end])).toEqual([
      [2, 5],
      [4, 5],
      [6, 8],
    ]);
  });
});

describe("query terms", () => {
  it.each([
    ["latency", ["wlatency*"], ["wlatency:*"]],
    ["a", ['"wa"'], ["wa"]],
    ["延迟", ['"c05ef608fdf"'], undefined],
    ["延", ["c05ef6*"], ["c05ef6:*"]],
    ["  !? ", [], []],
    ["same SAME", ["wsame*"], undefined],
  ])("%s", (q, fts, ts) => {
    expect(queryTerms(q).map(fts5Query)).toEqual(fts);
    if (ts) expect(queryTerms(q).map(tsQuery)).toEqual(ts);
  });

  it("makes a phrase of a longer run and caps the number of terms", () => {
    const [t] = queryTerms("延迟报告");
    expect(t?.tokens).toHaveLength(3);
    expect(tsQuery(t as NonNullable<typeof t>).split(" <-> ")).toHaveLength(3);
    expect(queryTerms(Array.from({ length: 50 }, (_, i) => `w${i}`).join(" "))).toHaveLength(12);
  });

  it("never lets query syntax through", () => {
    for (const q of [`" OR 1`, "a* NOT b", "x & !y | (z) <-> :*", "NEAR(a b)", "'; drop"]) {
      for (const t of queryTerms(q)) expect(t.tokens.join("")).toMatch(/^[a-z0-9]+$/);
    }
  });
});

describe("snippets", () => {
  it("highlights words, phrases and single characters", () => {
    expect(marked("The p99 Latency is fine", "laten p99")).toBe("The [p99] [Latency] is fine");
    expect(marked("本季度延迟报告如下", "延迟报告")).toBe("本季度[延迟报告]如下");
    expect(marked("本季度延迟报告", "迟")).toBe("本季度延[迟]报告");
    expect(marked("延迟和报告", "延迟报告")).toBe("延迟和报告");
  });

  it("shows the window with the most terms, cut between words", () => {
    const text = `alpha ${"filler ".repeat(80)}alpha beta gamma ${"tail ".repeat(80)}`;
    const s = marked(text, "alpha beta gamma", 120);
    expect(s).toContain("[alpha] [beta] [gamma]");
    expect(s.startsWith("…filler")).toBe(true);
    expect(s.endsWith("tail…")).toBe(true);
    expect(searchSnippet(text, queryTerms("alpha"), 120).text.length).toBeLessThanOrEqual(121);
  });

  it("starts at the beginning when nothing matches here", () => {
    expect(searchSnippet("one\n\n two", queryTerms("zzz"))).toEqual({
      text: "one two",
      highlights: [],
    });
  });
});
