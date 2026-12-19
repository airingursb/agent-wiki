import { describe, expect, it } from "vitest";
import { ID_PREFIXES, type IdKind, idKind, isId, newId } from "../src/ids.js";

describe("ids", () => {
  const kinds = Object.keys(ID_PREFIXES) as IdKind[];

  it.each(kinds)("generates well-formed %s ids", (kind) => {
    const id = newId(kind);
    expect(id).toMatch(new RegExp(`^${ID_PREFIXES[kind]}_[0-9a-hjkmnp-tv-z]{12}$`));
    expect(idKind(id)).toBe(kind);
    expect(isId(kind, id)).toBe(true);
  });

  it("does not repeat", () => {
    const seen = new Set(Array.from({ length: 1000 }, () => newId("page")));
    expect(seen.size).toBe(1000);
  });

  it.each([
    ["", null],
    ["pg_", null],
    ["pg_short", null],
    ["pg_0123456789ab", "page"],
    ["PG_0123456789ab", null],
    ["pg_0123456789ai", null], // i is not in the alphabet
    ["pg_0123456789abc", null],
    ["xx_0123456789ab", null],
    ["v_0123456789ab", "version"],
    ["usr_0123456789ab", "user"],
    ["req_0123456789ab", "request"],
    ["job_0123456789ab", "job"],
    ["u_0123456789ab", null],
  ])("idKind(%j) = %j", (value, kind) => {
    expect(idKind(value)).toBe(kind);
  });

  it("isId checks the kind", () => {
    expect(isId("version", "pg_0123456789ab")).toBe(false);
  });
});
