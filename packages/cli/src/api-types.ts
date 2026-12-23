/**
 * The slice of `api/openapi.yaml` (#4) the CLI uses for login, tokens and
 * publishing. Field names follow the contract; keep them in sync with it.
 */
export type Scope = "read" | "write" | "comment" | "share" | "tokens" | "admin";
export const SCOPES: readonly Scope[] = ["read", "write", "comment", "share", "tokens", "admin"];
export const DEFAULT_SCOPES: readonly Scope[] = ["read", "write", "comment", "share"];

export type Visibility = "private" | "password" | "internal" | "public";
export const VISIBILITIES: readonly Visibility[] = ["private", "password", "internal", "public"];

export type PageKind = "html" | "md" | "slides" | "app";
export const PUBLISHABLE_KINDS: readonly PageKind[] = ["html", "md", "slides"];

export interface UserRef {
  id: string;
  handle: string;
  name?: string | null;
}

export interface SpaceRef {
  id: string;
  name: string;
}

export interface VersionRef {
  id: string;
  number: number;
}

export interface Token {
  id: string;
  name: string;
  scopes: Scope[];
  space: SpaceRef | null;
  created_at: number;
  expires_at: number | null;
  last_used_at: number | null;
  revoked_at: number | null;
}

export type Me =
  | { kind: "anonymous" }
  | {
      kind: "user";
      user: UserRef;
      role: string;
      via: "session" | "token";
      scopes: Scope[];
      token?: Token;
      personal_space: SpaceRef;
    };

export interface PageLink {
  rel: string;
  url: string;
}

export interface Page {
  id: string;
  space: SpaceRef;
  slug: string;
  address: string;
  url: string;
  title: string;
  kind: PageKind;
  visibility: Visibility;
  links: PageLink[];
  live: VersionRef;
}

export interface Version extends VersionRef {
  kind: PageKind;
  title: string;
  note: string | null;
  size: number;
  sha256: string;
  base: VersionRef | null;
  forced: boolean;
  created_at: number;
}

export interface PublishResult {
  page: Page;
  version: Version;
  unchanged: boolean;
}

export interface CliLoginStart {
  code: string;
  verify_url: string;
  poll_token: string;
  interval_ms: number;
  expires_at: number;
}

export type CliLoginPoll =
  | { state: "pending" | "denied" | "expired" }
  | { state: "approved"; token: string; token_info?: Token; user?: UserRef };

export interface List<T> {
  items: T[];
  next_cursor: string | null;
}
