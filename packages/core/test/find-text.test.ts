import { describe, expect, it } from "vitest";
import { closestEnds, searchBudget, type TextAnchor, TextFinder } from "../src/index.js";

const anchor = (exact: string, o: { prefix?: string; suffix?: string; start?: number } = {}) => {
  const a: TextAnchor = { type: "text", quote: { exact } };
  if (o.prefix !== undefined) a.quote.prefix = o.prefix;
  if (o.suffix !== undefined) a.quote.suffix = o.suffix;
  if (o.start !== undefined) a.position = { start: o.start, end: o.start + exact.length };
  return a;
};
const found = (text: string, a: TextAnchor) => {
  const s = new TextFinder(text).find(a);
  return s && text.slice(s.start, s.end);
};

/** The textbook table, to check the bit-parallel version against. */
function slowEnds(text: string, needle: string, max: number) {
  let row = Array.from({ length: text.length + 1 }, () => 0);
  for (let i = 1; i <= needle.length; i++) {
    const next = [i];
    for (let j = 1; j <= text.length; j++) {
      next.push(
        Math.min(
          (row[j - 1] as number) + (needle[i - 1] === text[j - 1] ? 0 : 1),
          (row[j] as number) + 1,
          (next[j - 1] as number) + 1,
        ),
      );
    }
    row = next;
  }
  const edits = Math.min(...row.slice(1));
  if (!(edits <= max)) return null;
  return { edits, ends: row.flatMap((c, j) => (j > 0 && c === edits ? [j] : [])) };
}

describe("closestEnds", () => {
  it("agrees with the full edit-distance table", () => {
    // A small seeded generator, so a failure repeats.
    let seed = 7;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return Math.floor((seed / 2147483648) * n);
    };
    const word = (n: number, letters: number) =>
      Array.from({ length: n }, () => String.fromCharCode(97 + rand(letters))).join("");
    let matched = 0;
    for (let round = 0; round < 600; round++) {
      const letters = 2 + rand(4);
      // Around the 32-character block edges on purpose.
      const needle = word(1 + rand(100), letters);
      let text = word(rand(150), letters);
      if (round % 2) {
        const cut = rand(needle.length);
        text += `${needle.slice(0, cut)}${word(rand(4), letters)}${needle.slice(cut + rand(3))}${word(rand(40), letters)}`;
      }
      const max = rand(needle.length + 1);
      const want = text ? slowEnds(text, needle, max) : null;
      expect(closestEnds(text, needle, max), `${needle} in ${text} ≤ ${max}`).toEqual(want);
      if (want) matched++;
    }
    expect(matched).toBeGreaterThan(200);
  });
});

describe("TextFinder (§11.3)", () => {
  const para = "p99 latency dropped by 18% after we turned on the shared cache in March.";

  it("prefers context, then the nearest exact quote, then ignores whitespace", () => {
    const text = "alpha beta. gamma beta! beta? done";
    expect(new TextFinder(text).find(anchor("beta", { prefix: "gamma ", suffix: "!" }))).toEqual({
      start: 18,
      end: 22,
    });
    expect(new TextFinder(text).find(anchor("beta", { prefix: "XX", start: 25 }))?.start).toBe(24);
    expect(found("so p99   latency\n  dropped", anchor("p99 latency dropped"))).toBe(
      "p99   latency\n  dropped",
    );
  });

  it.each([
    ["a number changed", para.replace("18%", "21%")],
    ["a word changed", para.replace("turned on", "enabled")],
    ["words added", para.replace("shared cache", "new shared cache")],
    ["words removed", para.replace("shared ", "")],
    ["whitespace and a word changed", para.replace("latency dropped", "latency\n   fell")],
  ])("finds a lightly edited paragraph: %s", (_name, edited) => {
    const text = `Intro text. ${edited} More text follows here.`;
    expect(found(text, anchor(para, { start: 0 }))).toBe(edited);
  });

  it("finds it after it moved, even when it was also edited", () => {
    const edited = para.replace("18%", "21%");
    const text = `${"Filler sentence goes here. ".repeat(200)}${edited} The end.`;
    expect(found(text, anchor(para, { prefix: "Summary", start: 10 }))).toBe(edited);
  });

  it("stays out of the element next to it, and completes a changed word", () => {
    // Text nodes of neighbouring elements are joined without a space.
    const joined = "Latencyp99 latency (ms) dropped by 18%The rest stays.";
    expect(found(joined, anchor("p99 latency dropped by 18%"))).toBe(
      "p99 latency (ms) dropped by 18%",
    );
    expect(found("The latency always drops. Next.", anchor("latency always dropped"))).toBe(
      "latency always drops",
    );
  });

  it("may take a neighbouring word when the end of the quote was cut", () => {
    const text =
      "Intro. p99 latency dropped by 18% after we turned on the shared cache. More text.";
    expect(found(text, anchor(para))).toMatch(/^p99 latency .* shared cache\.( More)?$/);
  });

  it("orphans deleted and rewritten text", () => {
    expect(found("Nothing here talks about it any more.", anchor(para))).toBeNull();
    expect(
      found("The cache we enabled in March cut tail latency by about a fifth.", anchor(para)),
    ).toBeNull();
    expect(found("", anchor(para))).toBeNull();
  });

  it("needs unchanged context for a short quote", () => {
    // One edit away from "price list", but a different thing.
    expect(found("See the prize list for details.", anchor("price list"))).toBeNull();
    expect(
      found("Cost: 13 ms today", anchor("12 ms", { prefix: "Total cost: ", suffix: " today" })),
    ).toBe("13 ms");
    // Too short for even one edit.
    expect(found("a p95 b", anchor("p99", { prefix: "a ", suffix: " b" }))).toBeNull();
  });

  it("picks the closest of several candidates, then context, then distance", () => {
    const rows = "row eu-west has 1500 requests; row eu-east has 1700 requests; ";
    expect(found(rows, anchor("row eu-east has 1800 requests"))).toBe(
      "row eu-east has 1700 requests",
    );
    const twice = "A: the quick brown fix jumps. B: the quick brown fix jumps.";
    const s = new TextFinder(twice).find(
      anchor("the quick brown fox jumps", { prefix: "x jumps. B: ", start: 0 }),
    );
    expect(s?.start).toBe(twice.lastIndexOf("the quick"));
    const near = new TextFinder(twice).find(anchor("the quick brown fox jumps", { start: 40 }));
    expect(near?.start).toBe(twice.lastIndexOf("the quick"));
  });

  it("works for Chinese and other non-Latin text", () => {
    expect(
      found(
        "总结：缓存上线后，延迟下降了百分之二十一，效果很好。",
        anchor("缓存上线之后，延迟下降了百分之二十，效果明显"),
      ),
    ).toContain("延迟下降了百分之二十一");
  });

  it("skips the search and says so when over budget", () => {
    const text = "x".repeat(10_000);
    const budget = searchBudget(5_000);
    expect(new TextFinder(text).find(anchor(para), budget)).toBeNull();
    expect(budget.exhausted).toBe(true);
    // Exact matches cost nothing.
    const ok = searchBudget(0);
    expect(new TextFinder(`${text}${para}`).find(anchor(para), ok)).not.toBeNull();
    expect(ok.exhausted).toBe(false);
  });
});
