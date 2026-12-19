import { DEFAULT_PORT } from "@awiki/core";
import { serve } from "@hono/node-server";
import { createApp } from "./index.js";

const port = Number(process.env.AWIKI_PORT ?? DEFAULT_PORT);
serve({ fetch: createApp().fetch, port }, (info) => {
  console.log(`awiki server listening on http://localhost:${info.port}`);
});
