/**
 * `awiki space` (§12.3, D26, D35): list, create, show and change spaces,
 * their members and a team space's picture. The CLI side of space settings
 * (hard rule 1). Titles and names are written by people: marked untrusted.
 */
import { AwikiError, untrustedField, wrapUntrusted } from "@awiki/core";
import type { List } from "../api-types.js";
import { boolFlag, type ParsedArgs, stringFlag } from "../args.js";
import { type Ctx, emit, type Output } from "../context.js";
import { pictureFile, signedIn } from "./account.js";

export const SPACE_FLAGS = {
  title: "string",
  "default-visibility": "string",
  avatar: "string",
  "no-avatar": "boolean",
  add: "string",
  role: "string",
  remove: "string",
} as const;

interface UserRef {
  id: string;
  handle: string;
  display_name: string;
}

interface Space {
  id: string;
  name: string;
  title: string;
  kind: "personal" | "team";
  owner: UserRef;
  default_visibility: string;
  my_role: string | null;
  avatar_url: string | null;
  created_at: number;
}

interface Member {
  user: UserRef;
  role: string;
  added_by: UserRef;
  added_at: number;
}

const enc = encodeURIComponent;

const spaceOut = (s: Space) => ({
  ...s,
  title: untrustedField(s.title, `space ${s.name} title`),
  owner: {
    ...s.owner,
    display_name: untrustedField(s.owner.display_name, `@${s.owner.handle} name`),
  },
});

const memberOut = (m: Member) => ({
  ...m,
  user: { ...m.user, display_name: untrustedField(m.user.display_name, `@${m.user.handle} name`) },
  added_by: {
    ...m.added_by,
    display_name: untrustedField(m.added_by.display_name, `@${m.added_by.handle} name`),
  },
});

const line = (s: Space) =>
  `${s.name}  ${s.kind}  ${s.my_role ?? "—"}  new pages: ${s.default_visibility}${s.avatar_url ? "  picture" : ""}  ${s.title}`;

function needName(name: string | undefined, usage: string): string {
  if (!name) {
    throw new AwikiError("invalid_argument", "Name the space.", { next: [usage] });
  }
  return name;
}

export async function space(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const [sub, name] = args.positionals;
  const { client } = await signedIn(ctx, args);

  if (sub === undefined || sub === "ls" || sub === "list") {
    const res = await client.request<List<Space>>("GET", "/spaces", { query: { limit: 200 } });
    const items = res.body.items;
    return emit(
      ctx,
      { items: items.map(spaceOut), next_cursor: res.body.next_cursor },
      items.length ? wrapUntrusted(items.map(line).join("\n"), "space list") : "No spaces.",
    );
  }

  if (sub === "create") {
    const n = needName(name, 'awiki space create eng --title "Engineering"');
    const vis = stringFlag(args, "default-visibility");
    const res = await client.request<Space>("POST", "/spaces", {
      body: {
        name: n,
        ...(stringFlag(args, "title") ? { title: stringFlag(args, "title") } : {}),
        ...(vis ? { default_visibility: vis } : {}),
      },
    });
    return emit(
      ctx,
      spaceOut(res.body),
      `Created ${res.body.name}; you are its admin. Add people with: awiki space members ${res.body.name} --add <user> --role editor`,
    );
  }

  if (sub === "show") {
    const n = needName(name, "awiki space show eng");
    const res = await client.request<Space>("GET", `/spaces/${enc(n)}`);
    return emit(ctx, spaceOut(res.body), wrapUntrusted(line(res.body), `space ${n}`));
  }

  if (sub === "set") {
    const n = needName(name, "awiki space set eng --default-visibility internal");
    const title = stringFlag(args, "title");
    const vis = stringFlag(args, "default-visibility");
    const avatar = stringFlag(args, "avatar");
    const noAvatar = boolFlag(args, "no-avatar");
    if (avatar && noAvatar)
      throw new AwikiError("invalid_argument", "Give --avatar or --no-avatar, not both.");
    if (title === undefined && vis === undefined && !avatar && !noAvatar) {
      throw new AwikiError("invalid_argument", "Nothing to change.", {
        hint: "Give --title, --default-visibility, --avatar <file> or --no-avatar.",
        next: [`awiki space set ${n} --title "New title"`],
      });
    }
    const done: string[] = [];
    if (title !== undefined || vis !== undefined) {
      await client.request("PATCH", `/spaces/${enc(n)}`, {
        body: {
          ...(title !== undefined ? { title } : {}),
          ...(vis !== undefined ? { default_visibility: vis } : {}),
        },
      });
      if (title !== undefined) done.push("title changed");
      if (vis !== undefined) done.push(`new pages start ${vis}`);
    }
    if (avatar) {
      await client.request("PUT", `/spaces/${enc(n)}/avatar`, {
        raw: await pictureFile(ctx, avatar),
      });
      done.push("picture updated");
    }
    if (noAvatar) {
      await client.request("DELETE", `/spaces/${enc(n)}/avatar`);
      done.push("picture removed");
    }
    const res = await client.request<Space>("GET", `/spaces/${enc(n)}`);
    return emit(ctx, spaceOut(res.body), `${n}: ${done.join(", ")}.`);
  }

  if (sub === "members") {
    const n = needName(name, "awiki space members eng");
    const add = stringFlag(args, "add");
    const remove = stringFlag(args, "remove");
    const role = stringFlag(args, "role");
    if (add && remove)
      throw new AwikiError("invalid_argument", "Give --add or --remove, not both.");
    if (add) {
      const res = await client.request<Member>("PUT", `/spaces/${enc(n)}/members/${enc(add)}`, {
        body: { role: role ?? "editor" },
      });
      return emit(
        ctx,
        memberOut(res.body),
        `@${res.body.user.handle} is now ${res.body.role} in ${n}.`,
      );
    }
    if (remove) {
      await client.request("DELETE", `/spaces/${enc(n)}/members/${enc(remove)}`);
      return emit(ctx, { removed: remove, space: n }, `Removed @${remove} from ${n}.`);
    }
    if (role) {
      throw new AwikiError("invalid_argument", "--role goes with --add <user>.", {
        next: [`awiki space members ${n} --add <user> --role ${role}`],
      });
    }
    const res = await client.request<List<Member>>("GET", `/spaces/${enc(n)}/members`, {
      query: { limit: 200 },
    });
    const items = res.body.items;
    const text = items
      .map((m) => `@${m.user.handle}  ${m.role}  ${m.user.display_name}`)
      .join("\n");
    return emit(
      ctx,
      { items: items.map(memberOut), next_cursor: res.body.next_cursor },
      items.length
        ? wrapUntrusted(text, `space ${n} members`)
        : "No members (a personal space has none).",
    );
  }

  throw new AwikiError("invalid_argument", `Unknown space command "${sub}".`, {
    next: ["awiki space --help"],
  });
}
