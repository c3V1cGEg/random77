import express from "express";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startHttpServer, type RunningHttpServer } from "../../src/server/http/index.js";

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
  beforeAll(async () => {
    fs.writeFileSync(path.join(uiDir, "index.html"), "<html><head></head><body>ui</body></html>");
    const api = express.Router();
    api.get("/ping", (_q, r) => r.json({ ok: true }));
    api.post("/mutate", (_q, r) => r.json({ mutated: true }));
    const mcp = express.Router();
    mcp.all("/", (_q, r) => r.json({ mcp: true }));
    srv = await startHttpServer({ host: "127.0.0.1", port: 0, uiDir, apiRouter: api, mcpRouter: mcp });
  });
  afterAll(() => srv.close());

  it("binds to loopback and reports the actual URL", () => {
    expect(srv.url).toBe(`http://127.0.0.1:${srv.port}/`);
    expect(srv.port).toBeGreaterThan(0);
  });

  it("serves the UI without a login, token or cookie", async () => {
    const r = await raw(srv.port, { path: "/" });
    expect(r.status).toBe(200);
    expect(r.body).toContain("ui");
    expect(r.headers["set-cookie"]).toBeUndefined();
  });

  it.each(["/suites/s_1", "/runs/r_1", "/scenarios/sc_1", "/knowledge", "/knowledge/"])("serves the UI shell for the client route %s", async (p) => {
    const r = await raw(srv.port, { path: p });
    expect(r.status).toBe(200);
    expect(r.body).toContain("ui");
  });

  it("answers an unknown page with 404 and the UI shell, so the UI can say that the page does not exist", async () => {
    const r = await raw(srv.port, { path: "/knowledgebase", headers: { accept: "text/html" } });
    expect(r.status).toBe(404);
    expect(r.body).toContain("ui");
    expect((await raw(srv.port, { path: "/missing.js" })).status).toBe(404);
    expect((await raw(srv.port, { path: "/missing.js" })).body).not.toContain("ui");
  });

  it.each([
    [{ host: "evil.example:80" }, 403],
    [{ host: "127.0.0.1:1" }, 403],
    [{ origin: "http://evil.example" }, 403],
    [{ origin: "null" }, 403],
  ])("rejects forged host/origin %j", async (headers, status) => {
    expect((await raw(srv.port, { path: "/", headers })).status).toBe(status);
  });

  it("needs no credentials for the API or MCP; mutations must be JSON, from the UI's own origin", async () => {
    const json = { "content-type": "application/json" };
    expect((await raw(srv.port, { path: "/api/ping" })).status).toBe(200);
    expect((await raw(srv.port, { method: "POST", path: "/api/mutate", headers: json, body: "{}" })).status).toBe(200);
    expect((await raw(srv.port, { method: "POST", path: "/api/mutate", headers: { ...json, origin: `http://127.0.0.1:${srv.port}` }, body: "{}" })).status).toBe(200);
    // What a form on another site can send: not JSON, or from another origin.
    expect((await raw(srv.port, { method: "POST", path: "/api/mutate", headers: { "content-type": "text/plain" }, body: "{}" })).status).toBe(415);
    expect((await raw(srv.port, { method: "POST", path: "/api/mutate", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "a=1" })).status).toBe(415);
    expect((await raw(srv.port, { method: "POST", path: "/api/mutate", headers: { ...json, origin: "http://evil.example" }, body: "{}" })).status).toBe(403);
    expect((await raw(srv.port, { method: "POST", path: "/mcp" })).status).toBe(200);
  });
});
