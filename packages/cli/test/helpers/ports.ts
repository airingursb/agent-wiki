import { createServer } from "node:net";

export async function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const srv = createServer();
    srv.once("error", fail).listen(0, "127.0.0.1", () => {
      const address = srv.address();
      srv.close(() => ok(typeof address === "object" && address ? address.port : 0));
    });
  });
}

/** Two free ports that aren't adjacent, so a content port that fell back to port + 1 shows. */
export async function freePorts(): Promise<[number, number]> {
  const port = await freePort();
  for (;;) {
    const content = await freePort();
    if (content !== port + 1 && content !== port) return [port, content];
  }
}
