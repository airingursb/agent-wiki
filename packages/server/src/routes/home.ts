import type { Hono } from "hono";
import { type AppPageAssets, appPageHtml, setAppPageHeaders } from "../http/app-page.js";
import type { AppDeps, AppEnv } from "../http/env.js";
import { htmlPage } from "../http/html.js";
import { listSpacesForUser } from "../store/spaces.js";
import { readCtx } from "../store/tx.js";
import { getUser } from "../store/users.js";

/**
 * `/`: the signed-in home page (page list by space, design §8.1). The page
 * itself is a Preact entry that reads `GET /api/v1/pages`, so it sees exactly
 * what the API lets the viewer see. The embedded input names only the viewer
 * and the spaces they belong to.
 */
export function homeRoutes(
  app: Hono<AppEnv>,
  deps: AppDeps,
  loadAssets: () => Promise<AppPageAssets | null>,
): void {
  app.get("/", async (c) => {
    const { actor } = c.get("auth");
    if (actor.kind !== "user") return c.redirect("/login?next=%2F", 303);
    const ctx = readCtx(deps.db, deps.clock);
    const [user, spaces, assets] = await Promise.all([
      getUser(ctx, actor.userId),
      listSpacesForUser(ctx, actor.userId),
      loadAssets(),
    ]);
    if (!user) return c.redirect("/login?next=%2F", 303);
    if (!assets) {
      return htmlPage(
        c,
        "Reader not built",
        "<h1>The reader is not built</h1><p>Run <code>pnpm build</code>, then reload.</p>",
        503,
      );
    }
    const input = {
      me: { handle: user.handle, display_name: user.display_name, role: user.role },
      // Personal space first, then team spaces by name.
      spaces: spaces
        .map((s) => ({ name: s.name, kind: s.kind }))
        .sort((a, b) =>
          a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "personal" ? -1 : 1,
        ),
    };
    setAppPageHeaders(c);
    return c.html(appPageHtml({ title: "Pages", assets, inputId: "awiki-home", input }));
  });
}
