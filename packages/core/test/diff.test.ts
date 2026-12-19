import { describe, expect, it } from "vitest";
import { diffLines, merge3, splitLines, unifiedDiff } from "../src/diff/index.js";

describe("splitLines", () => {
  it.each([
    ["", []],
    ["a", ["a"]],
    ["a\n", ["a\n"]],
    ["a\nb", ["a\n", "b"]],
    ["a\r\nb\r\n", ["a\r\n", "b\r\n"]],
    ["\n\n", ["\n", "\n"]],
  ])("%j", (text, lines) => {
    expect(splitLines(text)).toEqual(lines);
    expect(splitLines(text).join("")).toBe(text);
  });
});

describe("diffLines", () => {
  it("finds nothing in identical texts", () => {
    const d = diffLines("a\nb\n", "a\nb\n");
    expect(d.identical).toBe(true);
    expect(d.chunks).toEqual([{ equal: true, aStart: 0, aEnd: 2, bStart: 0, bEnd: 2 }]);
  });

  it("is minimal for a simple edit", () => {
    const d = diffLines("a\nb\nc\n", "a\nx\nc\n");
    expect(d.chunks.map((c) => [c.equal, c.aEnd - c.aStart, c.bEnd - c.bStart])).toEqual([
      [true, 1, 1],
      [false, 1, 1],
      [true, 1, 1],
    ]);
  });

  it("treats a missing final newline as a change", () => {
    expect(diffLines("a\n", "a").identical).toBe(false);
  });

  it("treats CRLF and LF as different lines", () => {
    expect(diffLines("a\r\n", "a\n").identical).toBe(false);
  });

  it("handles empty inputs", () => {
    expect(diffLines("", "").chunks).toEqual([]);
    expect(diffLines("", "a\n").chunks).toEqual([
      { equal: false, aStart: 0, aEnd: 0, bStart: 0, bEnd: 1 },
    ]);
    expect(diffLines("a\n", "").chunks).toEqual([
      { equal: false, aStart: 0, aEnd: 1, bStart: 0, bEnd: 0 },
    ]);
  });
});

describe("unifiedDiff", () => {
  it("is empty for identical texts", () => {
    expect(unifiedDiff("a\n", "a\n")).toBe("");
  });

  it("writes GNU unified format with 3 lines of context", () => {
    const a = "1\n2\n3\n4\n5\n6\n7\n8\n9\n";
    const b = "1\n2\n3\n4\nfive\n6\n7\n8\n9\n";
    expect(unifiedDiff(a, b, { fromLabel: "v1", toLabel: "v2" })).toBe(
      "--- v1\n+++ v2\n@@ -2,7 +2,7 @@\n 2\n 3\n 4\n-5\n+five\n 6\n 7\n 8\n",
    );
  });

  it("merges hunks whose context overlaps and splits distant ones", () => {
    const a = `${Array.from({ length: 20 }, (_, i) => `${i + 1}\n`).join("")}`;
    const near = a.replace("5\n", "five\n").replace("10\n", "ten\n");
    expect(unifiedDiff(a, near).match(/^@@/gm)).toHaveLength(1);
    const far = a.replace("2\n", "two\n").replace("18\n", "eighteen\n");
    expect(unifiedDiff(a, far).match(/^@@/gm)).toHaveLength(2);
  });

  it("names the line before an empty range", () => {
    expect(unifiedDiff("", "a\n")).toBe("--- a\n+++ b\n@@ -0,0 +1 @@\n+a\n");
    expect(unifiedDiff("a\nb\n", "a\n")).toBe("--- a\n+++ b\n@@ -1,2 +1 @@\n a\n-b\n");
  });

  it("marks a missing final newline", () => {
    expect(unifiedDiff("a\n", "a")).toBe(
      "--- a\n+++ b\n@@ -1 +1 @@\n-a\n+a\n\\ No newline at end of file\n",
    );
  });

  it("honours context 0", () => {
    expect(unifiedDiff("1\n2\n3\n", "1\nx\n3\n", { context: 0 })).toBe(
      "--- a\n+++ b\n@@ -2 +2 @@\n-2\n+x\n",
    );
  });
});

describe("merge3", () => {
  const L = (...xs: string[]) => xs.map((x) => `${x}\n`).join("");

  it.each([
    ["nobody changed", L("a", "b"), L("a", "b"), L("a", "b"), L("a", "b")],
    ["only ours changed", L("a", "b", "c"), L("a", "B", "c"), L("a", "b", "c"), L("a", "B", "c")],
    ["only theirs changed", L("a", "b", "c"), L("a", "b", "c"), L("a", "b", "C"), L("a", "b", "C")],
    [
      "both changed different lines",
      L("a", "b", "c", "d", "e"),
      L("A", "b", "c", "d", "e"),
      L("a", "b", "c", "d", "E"),
      L("A", "b", "c", "d", "E"),
    ],
    ["both made the same change", L("a", "b"), L("a", "X"), L("a", "X"), L("a", "X")],
    ["insert at the start and end", L("m"), L("s", "m"), L("m", "e"), L("s", "m", "e")],
    [
      "one deletes, the other untouched",
      L("a", "b", "c"),
      L("a", "c"),
      L("a", "b", "c"),
      L("a", "c"),
    ],
    ["both delete the same line", L("a", "b", "c"), L("a", "c"), L("a", "c"), L("a", "c")],
    ["empty base, same insert", "", L("x"), L("x"), L("x")],
    ["only ours removed final newline", "a\nb\n", "a\nb", "a\nb\n", "a\nb"],
  ])("clean: %s", (_name, base, ours, theirs, expected) => {
    const r = merge3(base, ours, theirs);
    expect(r).toEqual({ clean: true, text: expected, conflicts: [] });
  });

  it("marks a conflict with base, in diff3 style by default", () => {
    const r = merge3(L("a", "b", "c"), L("a", "ours", "c"), L("a", "theirs", "c"), {
      labels: { ours: "report.html", base: "v3", theirs: "v4" },
    });
    expect(r.clean).toBe(false);
    expect(r.text).toBe(
      L(
        "a",
        "<<<<<<< report.html",
        "ours",
        "||||||| v3",
        "b",
        "=======",
        "theirs",
        ">>>>>>> v4",
        "c",
      ),
    );
    expect(r.conflicts).toEqual([{ line: 2, ours: "ours\n", base: "b\n", theirs: "theirs\n" }]);
  });

  it("leaves the base out in merge style", () => {
    const r = merge3(L("b"), L("o"), L("t"), { style: "merge" });
    expect(r.text).toBe(L("<<<<<<< ours", "o", "=======", "t", ">>>>>>> theirs"));
  });

  it("conflicts when one side edits a line the other deletes", () => {
    const r = merge3(L("a", "b", "c"), L("a", "B", "c"), L("a", "c"));
    expect(r.clean).toBe(false);
    expect(r.conflicts[0]).toMatchObject({ ours: "B\n", base: "b\n", theirs: "" });
  });

  it("keeps markers on their own lines when a side lacks a final newline", () => {
    const r = merge3("a\n", "x", "y");
    expect(r.text).toBe(
      L("<<<<<<< ours", "x", "||||||| base", "a", "=======", "y", ">>>>>>> theirs"),
    );
  });

  it("numbers conflict lines in the output", () => {
    const r = merge3(
      L("1", "2", "3", "4", "5", "6"),
      L("1", "A", "3", "4", "5", "C"),
      L("1", "B", "3", "4", "5", "D"),
    );
    expect(r.conflicts.map((c) => c.line)).toEqual([2, 12]);
    for (const c of r.conflicts) {
      expect(splitLines(r.text)[c.line - 1]).toBe("<<<<<<< ours\n");
    }
  });
});

// Property tests -----------------------------------------------------------------

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Random text from a small alphabet so lines repeat; sometimes no final newline or CRLF. */
function randomText(r: () => number, maxLines = 12): string {
  const n = Math.floor(r() * maxLines);
  let s = "";
  for (let i = 0; i < n; i++) s += `${"abcd"[Math.floor(r() * 4)]}${r() < 0.1 ? "\r\n" : "\n"}`;
  if (s && r() < 0.2) s = s.slice(0, -1);
  return s;
}

/** Random edits of `text`: replace, insert or delete some lines. */
function mutate(r: () => number, text: string): string {
  const lines = splitLines(text);
  const out: string[] = [];
  for (const l of lines) {
    const p = r();
    if (p < 0.15) continue;
    if (p < 0.3) out.push(`${"wxyz"[Math.floor(r() * 4)]}\n`);
    else out.push(l);
    if (r() < 0.1) out.push(`${"efgh"[Math.floor(r() * 4)]}\n`);
  }
  if (r() < 0.2) out.unshift("start\n");
  return out.join("");
}

/** An independent applier for unified diffs, to check hunk headers and bodies. */
function applyUnified(a: string, patch: string): string {
  if (patch === "") return a;
  const src = splitLines(a);
  const lines = splitLines(patch).slice(2);
  const out: string[] = [];
  let pos = 0;
  for (let i = 0; i < lines.length; ) {
    const m = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@\n$/.exec(lines[i] as string);
    if (!m) throw new Error(`bad hunk header: ${lines[i]}`);
    const count = m[2] === undefined ? 1 : Number(m[2]);
    const start = count === 0 ? Number(m[1]) : Number(m[1]) - 1;
    while (pos < start) out.push(src[pos++] as string);
    i++;
    while (i < lines.length && !(lines[i] as string).startsWith("@@")) {
      const l = lines[i] as string;
      const next = lines[i + 1];
      const noNl = next === "\\ No newline at end of file\n";
      const body = noNl ? l.slice(1, -1) : l.slice(1);
      if (l[0] === " ") {
        expect(src[pos]).toBe(body);
        out.push(body);
        pos++;
      } else if (l[0] === "-") {
        expect(src[pos]).toBe(body);
        pos++;
      } else if (l[0] === "+") out.push(body);
      else throw new Error(`bad line: ${l}`);
      i += noNl ? 2 : 1;
    }
  }
  while (pos < src.length) out.push(src[pos++] as string);
  return out.join("");
}

describe("properties", () => {
  const SEEDS = Array.from({ length: 400 }, (_, i) => i + 1);

  it("chunks cover both inputs and rebuild b from a", () => {
    for (const seed of SEEDS) {
      const r = rng(seed);
      const a = randomText(r);
      const b = r() < 0.5 ? mutate(r, a) : randomText(r);
      const d = diffLines(a, b);
      let ai = 0;
      let bi = 0;
      let rebuilt = "";
      for (const c of d.chunks) {
        expect([c.aStart, c.bStart], `seed ${seed}`).toEqual([ai, bi]);
        if (c.equal) expect(d.a.slice(c.aStart, c.aEnd)).toEqual(d.b.slice(c.bStart, c.bEnd));
        rebuilt += d.b.slice(c.bStart, c.bEnd).join("");
        ai = c.aEnd;
        bi = c.bEnd;
      }
      expect([ai, bi]).toEqual([d.a.length, d.b.length]);
      expect(rebuilt).toBe(b);
    }
  });

  it("is minimal on small inputs (matches a brute-force LCS)", () => {
    for (const seed of SEEDS) {
      const r = rng(seed);
      const a = splitLines(randomText(r));
      const b = splitLines(randomText(r));
      const w = b.length + 1;
      const lcs = new Int32Array((a.length + 1) * w); // lcs[i * w + j] = LCS of a[i..], b[j..]
      for (let i = a.length - 1; i >= 0; i--) {
        for (let j = b.length - 1; j >= 0; j--) {
          lcs[i * w + j] =
            a[i] === b[j]
              ? (lcs[(i + 1) * w + j + 1] as number) + 1
              : Math.max(lcs[(i + 1) * w + j] as number, lcs[i * w + j + 1] as number);
        }
      }
      const d = diffLines(a.join(""), b.join(""));
      const kept = d.chunks.filter((c) => c.equal).reduce((n, c) => n + c.aEnd - c.aStart, 0);
      expect(kept, `seed ${seed}`).toBe(lcs[0]);
    }
  });

  it("applying the unified diff to a gives b, for any context", () => {
    for (const seed of SEEDS) {
      const r = rng(seed);
      const a = randomText(r);
      const b = mutate(r, a);
      for (const context of [0, 1, 3]) {
        expect(applyUnified(a, unifiedDiff(a, b, { context })), `seed ${seed}`).toBe(b);
      }
    }
  });

  it("merge3 with one side unchanged returns the other side, cleanly", () => {
    for (const seed of SEEDS) {
      const r = rng(seed);
      const base = randomText(r);
      const x = mutate(r, base);
      expect(merge3(base, base, x), `seed ${seed}`).toEqual({
        clean: true,
        text: x,
        conflicts: [],
      });
      expect(merge3(base, x, base), `seed ${seed}`).toEqual({
        clean: true,
        text: x,
        conflicts: [],
      });
      expect(merge3(base, x, x), `seed ${seed}`).toEqual({ clean: true, text: x, conflicts: [] });
    }
  });

  it("merge3 combines edits to separate regions", () => {
    for (const seed of SEEDS) {
      const r = rng(seed);
      // Distinct lines in blocks of 3; ours edits even blocks, theirs odd ones,
      // leaving the first and last line of every block untouched.
      const blocks = 2 + Math.floor(r() * 5);
      const base = Array.from({ length: blocks * 3 }, (_, i) => `line ${i}\n`);
      const ours = base.map((l, i) =>
        i % 3 === 1 && Math.floor(i / 3) % 2 === 0 ? `ours ${i}\n` : l,
      );
      const theirs = base.map((l, i) =>
        i % 3 === 1 && Math.floor(i / 3) % 2 === 1 ? `theirs ${i}\n` : l,
      );
      const expected = base.map((l, i) => (ours[i] !== l ? ours[i] : theirs[i]));
      const res = merge3(base.join(""), ours.join(""), theirs.join(""));
      expect(res, `seed ${seed}`).toEqual({ clean: true, text: expected.join(""), conflicts: [] });
    }
  });

  it("merge3 output without conflicts never contains markers it did not get as input", () => {
    for (const seed of SEEDS) {
      const r = rng(seed);
      const base = randomText(r);
      const res = merge3(base, mutate(r, base), mutate(r, base));
      if (res.clean) expect(res.text).not.toMatch(/^(<<<<<<<|=======|>>>>>>>)/m);
      else expect(res.text.match(/^<<<<<<< /gm)).toHaveLength(res.conflicts.length);
    }
  });
});

describe("large inputs", () => {
  const big = (n: number, tag: string) =>
    Array.from(
      { length: n },
      (_, i) => `<p data-row="${i}">${tag} row ${i} of the report</p>\n`,
    ).join("");

  it("diffs a ~10 MiB page with scattered edits quickly", () => {
    const a = big(200_000, "x");
    const lines = splitLines(a);
    for (let i = 0; i < lines.length; i += 997) lines[i] = `<p>edited ${i}</p>\n`;
    const b = lines.join("");
    expect(a.length).toBeGreaterThan(9_000_000);
    const t0 = performance.now();
    const patch = unifiedDiff(a, b);
    const ms = performance.now() - t0;
    expect(patch.match(/^@@/gm)?.length).toBe(Math.ceil(200_000 / 997));
    expect(ms).toBeLessThan(5_000);
  });

  it("keeps large diffs tight when many lines repeat", () => {
    // Above the patience threshold; only the row lines are unique anchors.
    const a = Array.from({ length: 3_000 }, (_, i) => `<td>${i}</td>\n</div>\n`).join("");
    const b = a.replace("<td>1500</td>", "<td>fifteen hundred</td>");
    const changed = unifiedDiff(a, b)
      .split("\n")
      .filter((l) => /^[-+][^-+]/.test(l));
    expect(changed).toEqual(["-<td>1500</td>", "+<td>fifteen hundred</td>"]);
  });

  it("stays bounded on unrelated large inputs and is still correct", () => {
    const a = Array.from({ length: 50_000 }, (_, i) => `${i % 2 ? "a" : "b"}\n`).join("");
    const b = Array.from({ length: 50_000 }, (_, i) => `${i % 3 ? "a" : "c"}\n`).join("");
    const t0 = performance.now();
    const patch = unifiedDiff(a, b);
    expect(performance.now() - t0).toBeLessThan(5_000);
    expect(applyUnified(a, patch)).toBe(b);
  });

  it("does not overflow the stack on inputs that nest patience splits deeply", () => {
    // Each step reveals one new unique anchor per recursive split (found in review).
    // 20,000 steps (60,000 lines) overflow the stack on Node 22 without the depth cap.
    const a = ["a", "a"];
    const b = ["b", "b"];
    for (let i = 1; i <= 20_000; i++) {
      a.push(String(i), String(i - 1), "a");
      b.push(String(i), "b", String(i - 1));
    }
    const ta = a.join("\n");
    const tb = b.join("\n");
    const t0 = performance.now();
    const patch = unifiedDiff(ta, tb);
    expect(applyUnified(ta, patch)).toBe(tb);
    expect(merge3(ta, ta, tb).text).toBe(tb);
    expect(performance.now() - t0).toBeLessThan(5_000);
  });

  it("merges large inputs with separate edits", () => {
    const base = big(50_000, "x");
    const ours = base.replace("x row 10 of", "OURS row 10 of");
    const theirs = base.replace("x row 49000 of", "THEIRS row 49000 of");
    const t0 = performance.now();
    const res = merge3(base, ours, theirs);
    expect(performance.now() - t0).toBeLessThan(5_000);
    expect(res.clean).toBe(true);
    expect(res.text).toContain("OURS row 10 of");
    expect(res.text).toContain("THEIRS row 49000 of");
  });
});
