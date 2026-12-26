/** Version of the agent-wiki packages. Kept in sync across packages at release time. */
export const VERSION = "0.1.0";

/** Prefix of every HTTP API route. */
export const API_PREFIX = "/api/v1";

/** Port the server listens on when none is configured. */
export const DEFAULT_PORT = 7420;

export * from "./anchors.js";
export * from "./app-manifest.js";
export * from "./assets.js";
export * from "./chunks.js";
export * from "./diagrams.js";
export * from "./diff/index.js";
export * from "./errors.js";
export * from "./find-text.js";
export * from "./handoffs.js";
export * from "./ids.js";
export * from "./page-links.js";
export * from "./page-text.js";
export * from "./permissions.js";
export * from "./permissions-sql.js";
export * from "./rendition/index.js";
export * from "./search-terms.js";
export * from "./selector.js";
export * from "./untrusted.js";
