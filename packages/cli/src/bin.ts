#!/usr/bin/env node
import { spawn } from "node:child_process";
import { mkdir, open } from "node:fs/promises";
import { dirname } from "node:path";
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

io.startDetached = async (args, logFile) => {
  await mkdir(dirname(logFile), { recursive: true, mode: 0o700 });
  const log = await open(logFile, "w", 0o600);
  try {
    const child = spawn(process.execPath, [process.argv[1] as string, ...args], {
      stdio: ["ignore", log.fd, log.fd],
      detached: true,
      windowsHide: true,
    });
    const exited = new Promise((done) => {
      child.on("exit", done);
      child.on("error", done);
    });
    child.unref();
    return { exited };
  } finally {
    await log.close();
  }
};

const result = await run(process.argv.slice(2), io);
process.stdout.write(result.stdout);
process.stderr.write(result.stderr);
process.exitCode = result.code;
