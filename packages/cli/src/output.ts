import { AwikiError, isAwikiError } from "@awiki/core";

/** Turns anything thrown into stderr text and an exit code (AGENTS.md hard rule 2). */
export function renderError(err: unknown, json: boolean): { stderr: string; code: number } {
  const error = isAwikiError(err)
    ? err
    : new AwikiError("internal", "Unexpected error.", {
        hint: err instanceof Error ? err.message : undefined,
      } as { hint?: string });
  if (json) return { stderr: `${JSON.stringify(error)}\n`, code: error.exitCode };
  const lines = [`error: ${error.message}`];
  if (error.hint) lines.push(error.hint);
  if (error.next.length > 0) {
    lines.push("next:");
    for (const cmd of error.next) lines.push(`  ${cmd}`);
  }
  return { stderr: `${lines.join("\n")}\n`, code: error.exitCode };
}
