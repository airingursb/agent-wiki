#!/usr/bin/env node
import { spawn } from "node:child_process";
import { defaultIo, run } from "./run.js";

const io = defaultIo();
io.openUrl = (url) => {
  const [cmd, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]];
  try {
    const child = spawn(cmd, args as string[], { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
  } catch {
    // Best effort: the URL is printed on stderr either way.
  }
};

const result = await run(process.argv.slice(2), io);
process.stdout.write(result.stdout);
process.stderr.write(result.stderr);
process.exitCode = result.code;
