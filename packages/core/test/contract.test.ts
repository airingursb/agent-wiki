import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { ERROR_EXIT, ERROR_RETRYABLE, ERROR_STATUS, type ErrorCode } from "../src/errors.js";

// Keeps the three error lists in sync: core/errors.ts, api/openapi.yaml, docs/errors.md.

const root = new URL("../../../", import.meta.url);
const spec = parse(readFileSync(new URL("api/openapi.yaml", root), "utf8"));
const errorsDoc = readFileSync(new URL("docs/errors.md", root), "utf8");

/** Rows of the `## 2. Codes` table: code → { status, retryable, exit }. */
function docCodes(): Map<string, { status: number; retryable: boolean; exit: number }> {
  const section = errorsDoc.split(/^## 2\. Codes$/m)[1]?.split(/^## /m)[0] ?? "";
  const rows = new Map<string, { status: number; retryable: boolean; exit: number }>();
  for (const line of section.split("\n")) {
    const cells = line.split("|").map((c) => c.trim());
    const code = /^`([a-z_]+)`$/.exec(cells[1] ?? "")?.[1];
    if (!code || !/^\d{3}$/.test(cells[2] ?? "")) continue;
    rows.set(code, {
      status: Number(cells[2]),
      retryable: cells[3] === "yes",
      exit: Number(cells.at(-2)),
    });
  }
  return rows;
}

describe("error contract", () => {
  const codes = Object.keys(ERROR_STATUS).sort();

  it("lists the same codes in core, the OpenAPI spec and docs/errors.md", () => {
    expect([...spec.components.schemas.ErrorCode.enum].sort()).toEqual(codes);
    expect([...docCodes().keys()].sort()).toEqual(codes);
  });

  it("agrees on HTTP status, retryability and CLI exit code", () => {
    const xStatus = spec.components.schemas.ErrorCode["x-status"];
    for (const [code, row] of docCodes()) {
      const c = code as ErrorCode;
      expect(xStatus[c], code).toBe(ERROR_STATUS[c]);
      expect(row.status, code).toBe(ERROR_STATUS[c]);
      expect(row.retryable, code).toBe(ERROR_RETRYABLE[c]);
      expect(row.exit, code).toBe(ERROR_EXIT[c]);
    }
  });

  it("requires every field of the error body in the spec", () => {
    const body = spec.components.schemas.Error.properties.error;
    expect([...body.required].sort()).toEqual(
      ["code", "hint", "message", "next", "request_id", "retryable"].sort(),
    );
  });
});

describe("route contract", () => {
  // Design §9.5 (v0.1), plus space member routes for D26.
  const v01 = [
    "GET /health",
    "GET /ready",
    "POST /auth/login",
    "POST /auth/logout",
    "POST /auth/cli/start",
    "POST /auth/cli/poll",
    "GET /me",
    "GET /tokens",
    "POST /tokens",
    "DELETE /tokens/{token_id}",
    "GET /spaces",
    "POST /spaces",
    "GET /spaces/{space}",
    "PATCH /spaces/{space}",
    "GET /spaces/{space}/avatar",
    "PUT /spaces/{space}/avatar",
    "DELETE /spaces/{space}/avatar",
    "GET /spaces/{space}/members",
    "PUT /spaces/{space}/members/{user}",
    "DELETE /spaces/{space}/members/{user}",
    "POST /pages",
    "GET /pages",
    "GET /pages/{page_id}",
    "PATCH /pages/{page_id}",
    "DELETE /pages/{page_id}",
    "POST /pages/{page_id}/restore",
    "GET /pages/{page_id}/versions",
    "POST /pages/{page_id}/versions",
    "GET /resolve",
    "GET /pages/{page_id}/content",
    "GET /pages/{page_id}/rendition",
    "GET /pages/{page_id}/diff",
    "POST /pages/{page_id}/passes",
    "POST /pages/{page_id}/unlock",
    "GET /pages/{page_id}/grants",
    "PUT /pages/{page_id}/grants/{user}",
    "DELETE /pages/{page_id}/grants/{user}",
    // accounts (D30)
    "PATCH /me/profile",
    "PUT /me/password",
    "GET /me/sessions",
    "DELETE /me/sessions",
    "DELETE /me/sessions/{session_id}",
    "GET /invites",
    "POST /invites",
    "DELETE /invites/{invite_id}",
    "POST /invites/check",
    "POST /invites/accept",
    "PUT /me/avatar",
    "DELETE /me/avatar",
    "GET /users/{user}/avatar",
    // folders (D31)
    "GET /spaces/{space}/folders",
    "POST /spaces/{space}/folders",
    "PATCH /folders/{folder_id}",
    "DELETE /folders/{folder_id}",
    "PUT /folders/{folder_id}/pages/{page_id}",
    "DELETE /folders/{folder_id}/pages/{page_id}",
    // comments (D32)
    "GET /pages/{page_id}/comments",
    "POST /pages/{page_id}/comments",
    "PATCH /comments/{comment_id}",
    "DELETE /comments/{comment_id}",
    "POST /comments/{comment_id}/resolve",
    "POST /comments/{comment_id}/reopen",
    "PUT /comments/{comment_id}/reactions/{name}",
    "DELETE /comments/{comment_id}/reactions/{name}",
    // v0.2 events contract (D37)
    "GET /events",
    "GET /pages/{page_id}/events",
    "GET /pages/{page_id}/subscription",
    "PUT /pages/{page_id}/subscription",
    "DELETE /pages/{page_id}/subscription",
    // v0.2 handoffs contract (D21)
    "POST /comments/{comment_id}/handoffs",
    "GET /handoffs",
    "POST /handoffs/watch",
    "GET /handoffs/{handoff_id}",
    "POST /handoffs/{handoff_id}/claim",
    "POST /handoffs/{handoff_id}/working",
    "POST /handoffs/{handoff_id}/done",
    "POST /handoffs/{handoff_id}/failed",
    // v0.4 assets contract (D44)
    "GET /assets",
    "POST /assets",
    "GET /assets/{asset_id}",
    "DELETE /assets/{asset_id}",
    "GET /assets/{asset_id}/content",
    "GET /pages/{page_id}/assets",
    // v0.4 app pages contract (D45)
    "POST /blobs:check",
    "PUT /blobs/{sha256}",
    // v0.4 PDF and covers contract (D47)
    "POST /comments/{comment_id}/crop",
    "GET /comments/{comment_id}/crop",
    "POST /pages/{page_id}/pdf",
    "GET /pages/{page_id}/pdf",
    "GET /pages/{page_id}/cover",
    // v0.3 search contract (D39)
    "GET /search",
    "GET /pages/{page_id}/related",
    // v0.3 notifications contract (D40)
    "GET /notifications",
    "POST /notifications/read",
    // v0.3 sharing contract (D38)
    "GET /pages/{page_id}/share-links",
    "POST /pages/{page_id}/share-links",
    "DELETE /share-links/{share_link_id}",
    "POST /share-links/redeem",
    "POST /pages/{page_id}/access-requests",
    "GET /access-requests",
    "POST /access-requests/{access_request_id}/approve",
    "POST /access-requests/{access_request_id}/reject",
    // §18.6 metrics (#156); outside /api/v1
    "GET /metrics",
  ].sort();
  const methods = ["get", "put", "post", "patch", "delete"];

  it("has exactly the agreed routes", () => {
    const routes: string[] = [];
    for (const [path, item] of Object.entries(spec.paths as Record<string, object>)) {
      for (const m of methods) if (m in item) routes.push(`${m.toUpperCase()} ${path}`);
    }
    expect(routes.sort()).toEqual(v01);
  });

  it("serves every path under /api/v1 except /metrics, which is at the root", () => {
    expect(spec.servers.map((s: { url: string }) => s.url)).toEqual(["/api/v1"]);
    const outside: Record<string, string[]> = {};
    type Item = { servers?: { url: string }[] };
    for (const [path, item] of Object.entries(spec.paths as Record<string, Item>)) {
      if (item.servers) outside[path] = item.servers.map((s) => s.url);
    }
    expect(outside).toEqual({ "/metrics": ["/"] });
  });

  it("sends X-Request-Id on every response", () => {
    type Response = { $ref?: string; headers?: object };
    type Operation = { responses: Record<string, Response> };
    const resolve = (r: Response): Response =>
      r.$ref ? spec.components.responses[r.$ref.split("/").pop() as string] : r;
    const paths = spec.paths as Record<string, Record<string, Operation>>;
    for (const [path, item] of Object.entries(paths)) {
      for (const [method, op] of Object.entries(item)) {
        if (!methods.includes(method)) continue; // e.g. a path-level `servers`
        for (const [status, res] of Object.entries(op.responses)) {
          expect(resolve(res).headers, `${method} ${path} ${status}`).toHaveProperty(
            "X-Request-Id",
          );
        }
      }
    }
  });
});

describe("publish contract", () => {
  type Branch = { required?: string[]; properties?: Record<string, { const?: unknown }> };
  /** Evaluates just the `required` / `const` keywords the publish branches use. */
  const matches = (body: Record<string, unknown>, b: Branch) =>
    (b.required ?? []).every((k) => k in body) &&
    Object.entries(b.properties ?? {}).every(
      ([k, p]) => !("const" in p) || !(k in body) || body[k] === p.const,
    );

  it("requires base_version unless force is true (hard rule 4)", () => {
    const schema = spec.components.schemas.PublishVersionRequest;
    const branches = schema.anyOf as Branch[];
    expect(branches).toHaveLength(2);
    const valid = (body: Record<string, unknown>) => branches.some((b) => matches(body, b));
    expect(valid({ content: "x", base_version: "v_aaaaaaaaaaaa" })).toBe(true);
    expect(valid({ content: "x", force: true })).toBe(true);
    expect(valid({ content: "x", base_version: "v_aaaaaaaaaaaa", force: false })).toBe(true);
    expect(valid({ content: "x" })).toBe(false);
    expect(valid({ content: "x", force: false })).toBe(false);
  });

  it("keeps the live title on update", () => {
    const op = spec.paths["/pages/{page_id}/versions"].post;
    expect(op.description).toContain("live version's title is kept");
  });
});
