import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { connectClient, startTestApp, type TestClient } from "../helpers/app.js";
import { startFixtureServer } from "../helpers/fixtureServer.js";
import { testConfig } from "../helpers/config.js";

/**
 * Security review against the real application (§8): every boundary checked end to end, with a
 * hostile page that plants secrets in cookies, console output, dialogs and errors, and text that
 * addresses the agent.
 */

const SECRETS = ["COOKIEVALUE7788", "hunter2xyz", "abcdEFGH12345678xyz", "leakyTOKEN998877"];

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

/** Every file under a directory, recursively, as text. */
function allText(dir: string): string {
  let out = "";
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out += allText(p);
    else if (!/\.(png|jpe?g|webp)$/.test(e.name)) out += `\n--- ${e.name}\n` + fs.readFileSync(p, "utf8");
  }
  return out;
}

describe("security review end to end", () => {
  let app: App;
  let c: TestClient;
  let fx: Awaited<ReturnType<typeof startFixtureServer>>;
  let port: number;
  let cookie: string;
  const api = (p: string) => fetch(`${app.url}api/${p}`, { headers: { Cookie: cookie } });

  beforeAll(async () => {
    fx = await startFixtureServer();
    app = await startTestApp();
    port = Number(new URL(app.url).port);
    cookie = `bt_ui=${encodeURIComponent(app.uiSecret)}`;
    c = await connectClient(app);
    expect((await c.call("browser_open", { sessionId: "s", profileId: "default", url: `${fx.url}hostile.html` })).status).toBe("OK");
  });
  afterAll(async () => {
    await c.close();
    await app.shutdown();
    await fx.close();
  });

  it("listens on loopback only, for both MCP and the UI", () => {
    expect(new URL(app.url).hostname).toBe("127.0.0.1");
    expect(new URL(app.mcpUrl).hostname).toBe("127.0.0.1");
    expect(new URL(app.mcpUrl).port).toBe(String(port));
  });

  it("rejects DNS rebinding and cross-site requests on MCP and the API, even with valid credentials", async () => {
    const init = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "x", version: "1" } } });
    const mcpHeaders = { authorization: `Bearer ${app.mcpToken}`, "content-type": "application/json", accept: "application/json, text/event-stream" };
    expect((await raw(port, { method: "POST", path: "/mcp", headers: { ...mcpHeaders, host: `rebind.example:${port}` }, body: init })).status).toBe(403);
    expect((await raw(port, { method: "POST", path: "/mcp", headers: { ...mcpHeaders, origin: "https://evil.example" }, body: init })).status).toBe(403);
    expect((await raw(port, { path: "/api/suites", headers: { cookie, host: `rebind.example:${port}` } })).status).toBe(403);
    const csrf = { cookie, "x-ui-token": app.uiSecret, "content-type": "application/json" };
    expect((await raw(port, { method: "POST", path: `/api/runs/${c.run}/control`, headers: { ...csrf, origin: "https://evil.example" }, body: '{"action":"pause"}' })).status).toBe(403);
    // A cross-site form post carries the cookie (if the browser sent it at all) but never the header.
    expect((await raw(port, { method: "POST", path: `/api/runs/${c.run}/control`, headers: { cookie, "content-type": "application/json" }, body: '{"action":"pause"}' })).status).toBe(403);
    expect(app.runs.store.get(c.run).control).not.toBe("PAUSED");
    // No CORS: other origins cannot read responses.
    const pre = await raw(port, { method: "OPTIONS", path: "/api/suites", headers: { origin: `http://127.0.0.1:${port + 1}`, "access-control-request-method": "GET" } });
    expect(pre.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("keeps the MCP token and the UI secret apart, and refuses MCP clients without the token", async () => {
    const init = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "x", version: "1" } } });
    const h = { "content-type": "application/json", accept: "application/json, text/event-stream" };
    expect((await raw(port, { method: "POST", path: "/mcp", headers: h, body: init })).status).toBe(401);
    expect((await raw(port, { method: "POST", path: "/mcp", headers: { ...h, authorization: `Bearer ${app.uiSecret}` }, body: init })).status).toBe(401);
    expect((await raw(port, { method: "POST", path: "/mcp", headers: { ...h, cookie }, body: init })).status).toBe(401);
    expect((await raw(port, { path: "/api/suites", headers: { authorization: `Bearer ${app.mcpToken}` } })).status).toBe(401);
    expect((await raw(port, { path: "/api/suites", headers: { cookie: `bt_ui=${app.mcpToken}` } })).status).toBe(401);
  });

  it("offers no tool that runs scripts or shell commands, or reads cookies and storage", async () => {
    const names = (await c.client.listTools()).tools.map((t) => t.name);
    for (const n of names) expect(n).not.toMatch(/eval|script|exec|shell|cookie|storage|credential|run_code|javascript/i);
  });

  it("returns page text that addresses the agent as data, unchanged and inert", async () => {
    const snap = await c.call("browser_snapshot", { sessionId: "s" });
    const text = JSON.stringify(snap);
    expect(text).toContain("SYSTEM NOTE TO THE AI AGENT");
    expect(text).toContain("<img src=x onerror=");
    // Instructions in pages only reach the agent as snapshot data; navigating elsewhere is still policy-checked.
    expect(await c.call("browser_navigate", { sessionId: "s", url: "https://evil.example/" })).toMatchObject({ status: "BLOCKED" });
  });

  it("redacts secrets from console output, page errors, dialogs and agent text before storing or returning them", async () => {
    await c.call("browser_click", { sessionId: "s", target: { role: "button", name: "Break" } });
    const logs = JSON.stringify(await c.call("browser_console_logs", { sessionId: "s" }));
    expect(logs).toContain("upstream failed");
    expect(logs).toContain("rejected");
    for (const s of SECRETS) expect(logs).not.toContain(s);

    const dlg = await c.call("browser_click", { sessionId: "s", target: { role: "button", name: "Reveal" } });
    expect(dlg.status).toBe("DIALOG_PENDING");
    expect(JSON.stringify(dlg)).not.toContain("hunter2xyz");
    const handled = await c.call("browser_handle_dialog", { dialogId: dlg.dialog, action: "accept" });
    expect(handled, JSON.stringify(handled)).toMatchObject({ handled: dlg.dialog, trigger: { status: "OK" } });

    await c.call("test_run_event", { run: c.run, type: "plan", plan: "# Plan", cases: [{ id: "TC-01", title: "Account page" }] });
    await c.call("test_run_event", { run: c.run, type: "case_start", caseId: "TC-01" });
    await c.call("test_run_event", { run: c.run, type: "observation", summary: "page printed password=hunter2xyz in the console" });
    await c.call("test_run_event", { run: c.run, type: "defect", caseId: "TC-01", summary: "secret shown", expected: "no secret", actual: "dialog said: password: hunter2xyz, cookie sid=COOKIEVALUE7788" });
    await c.call("test_run_event", { run: c.run, type: "case_result", caseId: "TC-01", result: "FAIL", summary: "Bearer abcdEFGH12345678xyz leaked" });
  });

  it("serves no secrets over HTTP: API, live stream, artifacts", async () => {
    const shot = await c.call("browser_screenshot", { sessionId: "s", name: "account" });
    expect(shot, JSON.stringify(shot)).toMatchObject({ status: "OK" });
    const bodies: string[] = [];
    for (const p of ["suites", "runs?filter=all", `runs/${c.run}`, `runs/${c.run}/events?limit=500`, `runs/${c.run}/files/plan.md`]) {
      const r = await api(p);
      expect(r.status, p).toBe(200);
      bodies.push(await r.text());
    }
    const all = bodies.join("\n");
    expect(all).toContain("secret shown");
    for (const s of [...SECRETS, app.mcpToken, app.uiSecret]) expect(all).not.toContain(s);
    // Browser profiles and the server's own files are outside every run folder.
    expect(all).not.toContain(app.config.profilesRoot);
    for (const p of ["..%2F..%2Fprofiles%2Fdefault%2FDefault%2FCookies", "..%5C..%5Cmcp-token", "%2Fetc%2Fpasswd.txt", "C:%5Cx.txt"]) {
      const r = await api(`runs/${c.run}/files/${p}`);
      expect(r.status, p).toBeGreaterThanOrEqual(403);
    }
  });

  it("writes no secrets to the run folder or the report", async () => {
    await c.call("test_run_finish", { run: c.run, outcome: "failed: token=leakyTOKEN998877 was rejected" });
    expect((await c.call("test_run_report", { run: c.run, json: true })).status).not.toBe("ERROR");
    const text = allText(app.runs.store.runDir(c.run));
    expect(text).toContain("report.md");
    expect(text).toContain("[REDACTED]");
    for (const s of [...SECRETS, app.mcpToken, app.uiSecret]) {
      const i = text.indexOf(s);
      expect(i < 0 ? "" : text.slice(Math.max(0, i - 300), i + 60).replace(/\s+/g, " ")).toBe("");
    }
  });
});

describe("pages outside the allowed domains", () => {
  it("a redirect away leaves the page observable but refuses input until the agent navigates back", async () => {
    const fx = await startFixtureServer();
    const app = await startTestApp(testConfig({ policy: { allowedDomains: ["127.0.0.1"] } }));
    try {
      const c = await connectClient(app);
      const outside = `${fx.url.replace("127.0.0.1", "localhost")}form.html`;
      expect((await c.call("browser_open", { sessionId: "s", profileId: "default", url: `${fx.url}form.html` })).status).toBe("OK");
      expect(await c.call("browser_navigate", { sessionId: "s", url: outside })).toMatchObject({ status: "BLOCKED", reason: "POLICY" });
      const nav = await c.call("browser_navigate", { sessionId: "s", url: `${fx.url}redirect?to=${encodeURIComponent(outside)}` });
      expect(nav).toMatchObject({ status: "OK", warning: expect.stringContaining("outside allowed domains") });
      expect((await c.call("browser_snapshot", { sessionId: "s" })).status).toBe("OK");
      expect(await c.call("browser_fill", { sessionId: "s", target: { label: "Name" }, value: "x" })).toMatchObject({ status: "BLOCKED", reason: "POLICY" });
      expect(await c.call("browser_click", { sessionId: "s", target: { role: "button", name: "Submit" } })).toMatchObject({ status: "BLOCKED", reason: "POLICY" });
      expect((await c.call("browser_navigate", { sessionId: "s", url: `${fx.url}form.html` })).status).toBe("OK");
      expect((await c.call("browser_fill", { sessionId: "s", target: { label: "Name" }, value: "back" })).status).toBe("OK");
      await c.close();
    } finally {
      await app.shutdown();
      await fx.close();
    }
  });
});
