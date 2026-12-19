import { AwikiError, VERSION } from "@awiki/core";

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

const HELP = `awiki ${VERSION}: publish pages for humans to review

Usage: awiki <command> [options]

Commands land milestone by milestone; see the README roadmap.

Options:
  -h, --help       Show this help
  -v, --version    Print the version
      --json       Machine-readable output
`;

/** Runs the CLI without touching process state, so tests can call it directly. */
export function run(argv: string[]): RunResult {
  const json = argv.includes("--json");
  const args = argv.filter((a) => a !== "--json");
  const first = args[0];

  if (first === undefined || first === "-h" || first === "--help" || first === "help") {
    return { code: 0, stdout: HELP, stderr: "" };
  }
  if (first === "-v" || first === "--version") {
    return {
      code: 0,
      stdout: json ? `${JSON.stringify({ version: VERSION })}\n` : `${VERSION}\n`,
      stderr: "",
    };
  }

  const error = new AwikiError("invalid_argument", `Unknown command: ${first}`, {
    hint: "Run `awiki --help` to see available commands.",
    next: ["awiki --help"],
  });
  return {
    code: error.exitCode,
    stdout: "",
    stderr: json
      ? `${JSON.stringify(error)}
`
      : `error: ${error.message}
${error.hint}
`,
  };
}
