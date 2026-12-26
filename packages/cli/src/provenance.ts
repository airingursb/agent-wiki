import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { VERSION } from "@awiki/core";
import type { Env, Paths } from "./paths.js";
import { writeAtomic } from "./store.js";

const run = promisify(execFile);

/** What the CLI sends; the server adds actor, token, via and forced (§7.6). */
export interface Provenance {
  client: string;
  host?: string;
  cwd?: string;
  source?: string;
  git?: { remote?: string; commit?: string; dirty?: boolean };
  agent?: { name?: string; session: string };
}

/** `default` is privacy-reduced (D19); `full` sends raw values; `none` only client and agent. */
export type ProvenanceMode = "default" | "full" | "none";

export const PROVENANCE_MODES: readonly ProvenanceMode[] = ["default", "full", "none"];

export interface ProvenanceInput {
  mode: ProvenanceMode;
  env: Env;
  cwd: string;
  /** The published file, if any (none for `--stdin`). */
  source?: string | undefined;
  hostname: string;
  paths: Paths;
  client?: string | undefined;
}

/** Known agent session variables, checked in order. `AWIKI_AGENT_SESSION` wins. */
const AGENT_ENV: Array<[variable: string, name: string]> = [
  ["CLAUDE_SESSION_ID", "claude-code"],
  ["CLAUDE_CODE_SESSION_ID", "claude-code"],
  ["CODEX_SESSION_ID", "codex"],
  ["CURSOR_SESSION_ID", "cursor"],
];

/** `awiki/…`, or `awiki-mcp/…` for `awiki mcp`: the server tells `via` from it (§7.6). */
export function clientString(name = "awiki"): string {
  return `${name}/${VERSION} node/${process.versions.node} ${process.platform}-${process.arch}`;
}

export function agentFromEnv(env: Env): Provenance["agent"] | undefined {
  if (env.AWIKI_AGENT_SESSION) {
    return env.AWIKI_AGENT_NAME
      ? { name: env.AWIKI_AGENT_NAME, session: env.AWIKI_AGENT_SESSION }
      : { session: env.AWIKI_AGENT_SESSION };
  }
  for (const [variable, name] of AGENT_ENV) {
    const session = env[variable];
    if (session) return { name, session };
  }
  return undefined;
}

export async function collectProvenance(input: ProvenanceInput): Promise<Provenance> {
  const provenance: Provenance = { client: clientString(input.client) };
  const agent = agentFromEnv(input.env);
  if (agent) provenance.agent = agent;
  if (input.mode === "none") return provenance;

  const full = input.mode === "full";
  provenance.host = full ? input.hostname : await hashedHost(input.paths, input.hostname);

  const sourceAbs = input.source ? resolve(input.cwd, input.source) : undefined;
  const git = await gitInfo(sourceAbs ? dirname(sourceAbs) : input.cwd);
  if (full) provenance.cwd = input.cwd;
  else provenance.cwd = relativeCwd(input.cwd, git?.root);

  if (sourceAbs) provenance.source = full ? sourceAbs : relative(input.cwd, sourceAbs);
  if (git) {
    const info: NonNullable<Provenance["git"]> = { commit: git.commit, dirty: git.dirty };
    if (git.remote) info.remote = stripCredentials(git.remote);
    provenance.git = info;
  }
  return provenance;
}

/** `cwd` relative to the git root when it is inside the repo, else just its last segment. */
export function relativeCwd(cwd: string, gitRoot: string | undefined): string {
  if (gitRoot) {
    const rel = relative(gitRoot, cwd);
    if (rel === "") return ".";
    if (!rel.startsWith("..") && !isAbsolute(rel)) return rel;
  }
  return basename(cwd);
}

/** A stable, non-reversible per-machine name: sha256(salt + hostname), salt kept in state. */
export async function hashedHost(paths: Paths, hostname: string): Promise<string> {
  const saltFile = join(paths.stateDir, "machine-salt");
  let salt: string;
  try {
    salt = (await readFile(saltFile, "utf8")).trim();
  } catch {
    salt = randomBytes(32).toString("hex");
    await writeAtomic(saltFile, `${salt}\n`, 0o600);
  }
  return `h_${createHash("sha256").update(`${salt}:${hostname}`).digest("hex").slice(0, 16)}`;
}

/** Removes `user:pass@` from URL-style remotes; scp-style (`git@host:repo`) has no secret. */
export function stripCredentials(remote: string): string {
  try {
    const url = new URL(remote);
    if (!url.username && !url.password) return remote;
    url.username = "";
    url.password = "";
    return url.toString();
  } catch {
    return remote;
  }
}

interface GitInfo {
  root: string;
  commit: string;
  dirty: boolean;
  remote: string | null;
}

async function git(cwd: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await run("git", args, { cwd, timeout: 5000 });
    return stdout.trim();
  } catch {
    return null;
  }
}

export async function gitInfo(dir: string): Promise<GitInfo | null> {
  const root = await git(dir, ["rev-parse", "--show-toplevel"]);
  if (!root) return null;
  const commit = await git(dir, ["rev-parse", "HEAD"]);
  if (!commit || !/^[0-9a-f]{7,64}$/.test(commit)) return null;
  const status = await git(dir, ["status", "--porcelain", "--untracked-files=no"]);
  const remote = await git(dir, ["config", "--get", "remote.origin.url"]);
  return { root, commit, dirty: Boolean(status), remote: remote || null };
}
