/** `awiki pdf` (§14.5, D47): asks for the PDF, waits until the server has made it, saves it. */
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { AwikiError } from "@awiki/core";
import { boolFlag, type ParsedArgs, stringFlag } from "../args.js";
import { type Ctx, emit, type Output } from "../context.js";
import { resolvePage, versionQuery } from "../target.js";

export const PDF_FLAGS = {
  version: "string",
  paper: "string",
  landscape: "boolean",
  out: "string",
} as const;

interface Pdf {
  state: "pending" | "ready" | "failed";
  version: { id: string; number: number };
  paper: string;
  landscape: boolean;
  size: number | null;
}

const POLL_MS = 1000;
/** Longer than the server's own limit for two tries. */
const MAX_POLLS = 120;
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;

export async function pdf(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const paper = stringFlag(args, "paper");
  if (paper !== undefined && !["a4", "letter", "slide"].includes(paper)) {
    throw new AwikiError("invalid_argument", "--paper must be a4, letter or slide.", {
      details: { field: "paper", reason: "invalid" },
    });
  }
  const t = await resolvePage(ctx, args.positionals[0], stringFlag(args, "server"));
  const version = versionQuery(t, stringFlag(args, "version"));
  const ask = async (v: string | undefined) =>
    (
      await t.client.request<Pdf>("POST", `/pages/${t.page}/pdf`, {
        body: {
          ...(v ? { version: v } : {}),
          ...(paper ? { paper } : {}),
          ...(boolFlag(args, "landscape") ? { landscape: true } : {}),
        },
      })
    ).body;
  let r = await ask(version);
  // The version it started with, also when a new one is published meanwhile.
  const pinned = r.version.id;
  for (let i = 0; r.state === "pending"; i++) {
    if (i === MAX_POLLS) {
      throw new AwikiError("unavailable", "The server is still making the PDF.", {
        hint: "It carries on by itself: run the same command again in a minute.",
      });
    }
    await ctx.io.sleep(POLL_MS);
    r = await ask(pinned);
  }
  if (r.state === "failed") {
    throw new AwikiError("unavailable", `The server couldn't print ${t.page}.`, {
      hint: "The page may never finish loading, or be too large. Try again in ten minutes, or print it from your browser.",
      retryable: false,
      next: [`awiki open ${t.page}`],
      details: { dependency: "chromium", reason: "failed" },
    });
  }
  const res = await t.client.requestRaw("GET", `/pages/${t.page}/pdf`, {
    query: {
      version: pinned,
      paper: r.paper,
      ...(r.landscape ? { landscape: "true" } : {}),
    },
    timeoutMs: DOWNLOAD_TIMEOUT_MS,
  });
  const bytes = new Uint8Array(await res.arrayBuffer());
  // Named by the page's id: its title and slug are someone else's words.
  const file = resolve(ctx.io.cwd, stringFlag(args, "out") ?? `${t.page}.pdf`);
  await writeFile(file, bytes);
  return emit(
    ctx,
    {
      page: t.page,
      version: r.version,
      paper: r.paper,
      landscape: r.landscape,
      out: file,
      size: bytes.length,
    },
    `wrote ${file} (v${r.version.number}, ${r.paper}${r.landscape ? " landscape" : ""})`,
  );
}
