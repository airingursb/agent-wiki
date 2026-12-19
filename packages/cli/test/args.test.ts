import { describe, expect, it } from "vitest";
import { parseArgs } from "../src/args.js";

const spec = { title: "string", force: "boolean" } as const;

describe("parseArgs", () => {
  it.each([
    [["a.html"], ["a.html"], {}],
    [["a.html", "--title", "Q4"], ["a.html"], { title: "Q4" }],
    [["--title=Q4 report", "a.html"], ["a.html"], { title: "Q4 report" }],
    [["--force", "a.html", "--json"], ["a.html"], { force: true, json: true }],
    [["--", "--title"], ["--title"], {}],
    [["-h"], [], { help: true }],
    [["-"], ["-"], {}],
  ])("%j", (argv, positionals, flags) => {
    const r = parseArgs(argv, spec, "publish");
    expect(r.positionals).toEqual(positionals);
    expect(Object.fromEntries(r.flags)).toEqual(flags);
  });

  it.each([
    [["--titel", "x"], "Unknown option --titel"],
    [["--title"], "--title needs a value"],
    [["--title", "--force"], "--title needs a value"],
    [["--force=yes"], "--force does not take a value"],
  ])("rejects %j", (argv, message) => {
    expect(() => parseArgs(argv, spec, "publish")).toThrow(message);
  });
});
