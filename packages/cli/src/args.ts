import { AwikiError } from "@awiki/core";

/**
 * How a flag takes its value: `string` flags need one, `list` flags need one
 * each time and may be repeated, `boolean` flags never take one.
 */
export type FlagSpec = Record<string, "string" | "list" | "boolean">;

export interface ParsedArgs {
  positionals: string[];
  flags: Map<string, string | true>;
  /** Every value of each `list` flag, in order. */
  lists: Map<string, string[]>;
}

/** Flags every command accepts. */
export const GLOBAL_FLAGS: FlagSpec = { json: "boolean", help: "boolean", server: "string" };

/**
 * Parses `--name value`, `--name=value`, boolean `--name`, `-h` and `--` (end of
 * flags). Unknown flags are an error, so a typo never silently changes what a
 * command does.
 */
export function parseArgs(argv: string[], spec: FlagSpec, command: string): ParsedArgs {
  const all: FlagSpec = { ...GLOBAL_FLAGS, ...spec };
  const positionals: string[] = [];
  const flags = new Map<string, string | true>();
  const lists = new Map<string, string[]>();
  for (let i = 0; i < argv.length; i++) {
    // Single-letter aliases a command declares (`-q` for `--q` in list): `-x` → `--x`.
    const given = argv[i] as string;
    const arg =
      /^-[a-z]$/.test(given) && given !== "-h" && all[given.slice(1)] ? `-${given}` : given;
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg === "-h") {
      flags.set("help", true);
      continue;
    }
    if (!arg.startsWith("--") || arg === "-") {
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    const type = all[name];
    if (!type) {
      throw new AwikiError("invalid_argument", `Unknown option --${name} for \`${command}\`.`, {
        hint: `Run \`awiki ${command} --help\` to see its options.`,
        next: [`awiki ${command} --help`],
      });
    }
    if (type === "boolean") {
      if (eq !== -1) {
        throw new AwikiError("invalid_argument", `--${name} does not take a value.`);
      }
      flags.set(name, true);
      continue;
    }
    let value: string | undefined;
    if (eq !== -1) value = arg.slice(eq + 1);
    else {
      value = argv[i + 1];
      i++;
    }
    if (value === undefined || (eq === -1 && value.startsWith("--"))) {
      throw new AwikiError("invalid_argument", `--${name} needs a value.`, {
        hint: `Run \`awiki ${command} --help\` to see its options.`,
      });
    }
    if (type === "list") lists.set(name, [...(lists.get(name) ?? []), value]);
    else flags.set(name, value);
  }
  return { positionals, flags, lists };
}

export function stringFlag(args: ParsedArgs, name: string): string | undefined {
  const value = args.flags.get(name);
  return typeof value === "string" ? value : undefined;
}

export function listFlag(args: ParsedArgs, name: string): string[] {
  return args.lists.get(name) ?? [];
}

export function boolFlag(args: ParsedArgs, name: string): boolean {
  return args.flags.get(name) === true;
}
