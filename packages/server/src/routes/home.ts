import { canCreateIn } from "@awiki/core";
import type { Hono } from "hono";
import { type AppPageAssets, appPageHtml, setAppPageHeaders } from "../http/app-page.js";
import type { AppDeps, AppEnv } from "../http/env.js";
import { htmlPage } from "../http/html.js";
import { avatarUrl } from "../http/serialize.js";
import { listSpacesForUser } from "../store/spaces.js";
import { readCtx } from "../store/tx.js";
import { getUser } from "../store/users.js";
import { spaceAccessFor } from "./folders.js";

/**
 * `/`: the signed-in home page (page list by space, design §8.1). The page
 * itself is a Preact entry that reads `GET /api/v1/pages`, so it sees exactly
 * what the API lets the viewer see. The embedded input names only the viewer
 * and the spaces they belong to.
 */
const HOME_ENTRY = "src/home/main.tsx";
const ACCOUNT_ENTRY = "src/account/main.tsx";

const NOT_BUILT =
  "<h1>The reader is not built</h1><p>Run <code>pnpm build</code>, then reload.</p>";

export function homeRoutes(
  app: Hono<AppEnv>,
  deps: AppDeps,
  loadAssets: (entry: string) => Promise<AppPageAssets | null>,
): void {
  app.get("/", async (c) => {
    const { actor } = c.get("auth");
    if (actor.kind !== "user") return c.redirect("/login?next=%2F", 303);
    const ctx = readCtx(deps.db, deps.clock);
    const [user, spaces, assets] = await Promise.all([
      getUser(ctx, actor.userId),
      listSpacesForUser(ctx, actor.userId),
      loadAssets(HOME_ENTRY),
    ]);
    if (!user) return c.redirect("/login?next=%2F", 303);
    if (!assets) {
      return htmlPage(c, "Reader not built", NOT_BUILT, 503);
    }
    const input = {
      me: {
        handle: user.handle,
        display_name: user.display_name,
        role: user.role,
        avatar_url: avatarUrl(user.id, user.avatar_sha256),
      },
      // Personal space first, then team spaces by name. `can_edit` only
      // decides which buttons show; the API checks every change again.
      spaces: (
        await Promise.all(
          spaces.map(async (s) => ({
            name: s.name,
            kind: s.kind,
            can_edit: canCreateIn(actor, await spaceAccessFor(ctx, actor, s)),
          })),
        )
      ).sort((a, b) =>
        a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "personal" ? -1 : 1,
      ),
    };
    setAppPageHeaders(c);
    return c.html(appPageHtml({ title: "Pages", assets, inputId: "awiki-home", input }));
  });

  // The account center (D30): everything on it comes from the API.
  app.get("/account", async (c) => {
    const { actor } = c.get("auth");
    if (actor.kind !== "user") return c.redirect("/login?next=%2Faccount", 303);
    const ctx = readCtx(deps.db, deps.clock);
    const [user, assets] = await Promise.all([
      getUser(ctx, actor.userId),
      loadAssets(ACCOUNT_ENTRY),
    ]);
    if (!user) return c.redirect("/login?next=%2Faccount", 303);
    if (!assets) return htmlPage(c, "Reader not built", NOT_BUILT, 503);
    const input = {
      mode: "account",
      me: {
        id: user.id,
        handle: user.handle,
        display_name: user.display_name,
        role: user.role,
        avatar_url: avatarUrl(user.id, user.avatar_sha256),
      },
      // Admin features need the admin scope too, which sessions always have.
      admin: user.role === "admin",
      public_url: deps.config.publicUrl,
    };
    setAppPageHeaders(c);
    return c.html(appPageHtml({ title: "Account", assets, inputId: "awiki-account", input }));
  });

  // Accepting an invite (D30). The code is in the URL fragment, which the
  // server never sees; the page posts it to /api/v1/invites/check and /accept.
  app.get("/invite", async (c) => {
    const assets = await loadAssets(ACCOUNT_ENTRY);
    if (!assets) return htmlPage(c, "Reader not built", NOT_BUILT, 503);
    const { actor } = c.get("auth");
    const input = { mode: "invite", signed_in: actor.kind === "user" };
    setAppPageHeaders(c);
    // Browsers never put the fragment in a Referer, so the default policy is safe;
    // no-referrer would turn our own POSTs' Origin into "null" and block sign-in.
    return c.html(appPageHtml({ title: "Join", assets, inputId: "awiki-account", input }));
  });
}
