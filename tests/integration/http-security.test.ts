import express from "express";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startHttpServer, type RunningHttpServer, loadOrCreateMcpToken } from "../../src/server/http/index.js";

/** Raw request so Host/Origin headers can be forged (fetch forbids setting Host). */
function raw(port: number, opts: { method?: string; path: string; headers?: Record<string, string>; body?: string }): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method: opts.method ?? "GET", path: opts.path, headers: { host: `127.0.0.1:${port}`, ...opts.headers } }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
    });
    req.on("error", reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

describe("embedded HTTP server security", () => {
  let srv: RunningHttpServer;
  const uiDir = fs.mkdtempSync(path.join(os.tmpdir(), "btui-"));
  const secret = "ui-secret-value-123456";
  const token = "mcp-token-value-1234567";
  beforeAll(async () => {
    fs.writeFileSync(path.join(uiDir, "index.html"), "<html><head></head><body>ui</body></html>");
    const api = express.Router();
    api.get("/ping", (_q, r) => r.json({ ok: true }));
    api.post("/mutate", (_q, r) => r.json({ mutated: true }));
    const mcp = express.Router();
    mcp.all("/", (_q, r) => r.json({ mcp: true }));
    srv = await startHttpServer({ host: "127.0.0.1", port: 0, uiDir, uiSecret: secret, mcpToken: token, apiRouter: api, mcpRouter: mcp });
  });
  afterAll(() => srv.close());

  it("binds to loopback and reports the actual URL", () => {
    expect(srv.url).toBe(`http://127.0.0.1:${srv.port}/`);
    expect(srv.port).toBeGreaterThan(0);
  });

  it("serves the UI with an injected token and a SameSite=Strict cookie", async () => {
    const r = await raw(srv.port, { path: "/" });
    expect(r.status).toBe(200);
    expect(r.body).toContain(`<meta name="bt-ui-token" content="${secret}"`);
    expect(String(r.headers["set-cookie"])).toMatch(/HttpOnly; SameSite=Strict/);
  });

  it.each([
    [{ host: "evil.example:80" }, 403],
    [{ host: "127.0.0.1:1" }, 403],
    [{ origin: "http://evil.example" }, 403],
    [{ origin: "null" }, 403],
  ])("rejects forged host/origin %j", async (headers, status) => {
    expect((await raw(srv.port, { path: "/", headers })).status).toBe(status);
  });

  it("requires the UI cookie for API reads and the CSRF header for mutations", async () => {
    const cookie = `bt_ui=${secret}`;
    expect((await raw(srv.port, { path: "/api/ping" })).status).toBe(401);
    expect((await raw(srv.port, { path: "/api/ping", headers: { cookie } })).status).toBe(200);
    expect((await raw(srv.port, { method: "POST", path: "/api/mutate", headers: { cookie } })).status).toBe(403);
    expect((await raw(srv.port, { method: "POST", path: "/api/mutate", headers: { cookie, "x-ui-token": "wrong-secret-value-12345" } })).status).toBe(403);
    expect((await raw(srv.port, { method: "POST", path: "/api/mutate", headers: { cookie, "x-ui-token": secret } })).status).toBe(200);
    expect((await raw(srv.port, { method: "POST", path: "/api/mutate", headers: { cookie, "x-ui-token": secret, origin: "http://evil.example" } })).status).toBe(403);
  });

  it("requires the MCP bearer token", async () => {
    expect((await raw(srv.port, { method: "POST", path: "/mcp" })).status).toBe(401);
    expect((await raw(srv.port, { method: "POST", path: "/mcp", headers: { authorization: "Bearer nope" } })).status).toBe(401);
    expect((await raw(srv.port, { method: "POST", path: "/mcp", headers: { authorization: `Bearer ${token}` } })).status).toBe(200);
  });

  it("persists a stable MCP token with private file permissions", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bttok-"));
    const a = loadOrCreateMcpToken(dir, undefined);
    const b = loadOrCreateMcpToken(dir, undefined);
    expect(a.token).toBe(b.token);
    expect(fs.statSync(a.file).mode & 0o777).toBe(0o600);
  });
});
