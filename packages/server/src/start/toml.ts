/**
 * The subset of TOML that `awiki.toml` needs (§18.2): comments, `[table]`
 * headers, and `key = value` with basic or literal strings, integers and
 * booleans. Keys come back flattened with dots (`content.external`). Arrays,
 * inline tables, dates and multi-line strings are rejected with the line
 * number, so a config never half-loads. Small on purpose: no new dependency.
 */

export type TomlValue = string | number | boolean;

const BARE_KEY = /^[A-Za-z0-9_-]+$/;

function parseKey(raw: string, line: number): string {
  const parts = raw.split(".").map((p) => p.trim());
  for (const p of parts) {
    if (!BARE_KEY.test(p)) throw new Error(`awiki.toml line ${line}: unsupported key "${raw}"`);
  }
  return parts.join(".");
}

const ESCAPES: Record<string, string> = { '"': '"', "\\": "\\", n: "\n", t: "\t", r: "\r" };

function parseValue(raw: string, line: number): TomlValue {
  const fail = () => new Error(`awiki.toml line ${line}: unsupported value ${raw}`);
  if (raw.startsWith('"')) {
    let out = "";
    let i = 1;
    for (; i < raw.length; i++) {
      const ch = raw[i] as string;
      if (ch === '"') break;
      if (ch === "\\") {
        const esc = ESCAPES[raw[i + 1] ?? ""];
        if (esc === undefined) throw fail();
        out += esc;
        i++;
      } else {
        out += ch;
      }
    }
    if (i >= raw.length || stripComment(raw.slice(i + 1)).trim() !== "") throw fail();
    return out;
  }
  if (raw.startsWith("'")) {
    const end = raw.indexOf("'", 1);
    if (end < 0 || stripComment(raw.slice(end + 1)).trim() !== "") throw fail();
    return raw.slice(1, end);
  }
  const bare = stripComment(raw).trim();
  if (bare === "true") return true;
  if (bare === "false") return false;
  if (/^[+-]?(0|[1-9][0-9_]*)$/.test(bare)) return Number(bare.replace(/_/g, ""));
  throw fail();
}

function stripComment(s: string): string {
  const i = s.indexOf("#");
  return i < 0 ? s : s.slice(0, i);
}

export function parseToml(text: string): Record<string, TomlValue> {
  const out: Record<string, TomlValue> = {};
  let table = "";
  const lines = text.split(/\r?\n/);
  for (let n = 0; n < lines.length; n++) {
    const line = (lines[n] as string).trim();
    if (line === "" || line.startsWith("#")) continue;
    if (line.startsWith("[")) {
      const m = /^\[([^\][]+)\]\s*(#.*)?$/.exec(line);
      if (!m) throw new Error(`awiki.toml line ${n + 1}: unsupported table header`);
      table = parseKey(m[1] as string, n + 1);
      continue;
    }
    const eq = line.indexOf("=");
    if (eq < 0) throw new Error(`awiki.toml line ${n + 1}: expected key = value`);
    const key = parseKey(line.slice(0, eq).trim(), n + 1);
    const full = table ? `${table}.${key}` : key;
    if (full in out) throw new Error(`awiki.toml line ${n + 1}: duplicate key ${full}`);
    out[full] = parseValue(line.slice(eq + 1).trim(), n + 1);
  }
  return out;
}
