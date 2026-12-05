import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SITE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../fixtures/site");

export interface FixtureServer {
  url: string;
  origin: string;
  close(): Promise<void>;
}

/**
 * Static fixture application with a few dynamic endpoints for failure and login simulation, and an
 * approval workflow (`/approval/*.html` over `/api/requests`) whose state is kept on the server, so
 * sessions with separate profiles see the same requests.
 */
export async function startFixtureServer(): Promise<FixtureServer> {
  const requests: { id: string; title: string; amount: number; status: "pending" | "approved" }[] = [];
  const json = (res: http.ServerResponse, code: number, body: unknown) => {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", "http://localhost");
    if (u.pathname === "/api/requests" && req.method === "POST") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const b = JSON.parse(body || "{}") as { title?: string; amount?: number };
      const q = { id: `REQ-${1001 + requests.length}`, title: String(b.title ?? "").slice(0, 200), amount: Number(b.amount ?? 0), status: "pending" as const };
      requests.push(q);
      return json(res, 201, q);
    }
    if (u.pathname === "/api/requests") return json(res, 200, requests);
    const m = /^\/api\/requests\/([A-Z]+-\d+)(\/approve)?$/.exec(u.pathname);
    if (m) {
      const q = requests.find((x) => x.id === m[1]);
      if (!q) return json(res, 404, { error: "not found" });
      if (m[2] && req.method === "POST") q.status = "approved";
      return json(res, 200, q);
    }
    if (u.pathname === "/api/fail") {
      res.writeHead(500, { "content-type": "application/json" });
      res.end('{"error":"boom"}');
      return;
    }
    if (u.pathname === "/slow-page") {
      const ms = Math.min(Number(u.searchParams.get("ms") ?? 1000), 20_000);
      await new Promise((r) => setTimeout(r, ms));
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><title>Slow ${ms}</title><h1>Slow page</h1>`);
      return;
    }
    if (u.pathname === "/redirect") {
      res.writeHead(302, { location: u.searchParams.get("to") ?? "/" });
      res.end();
      return;
    }
    if (u.pathname === "/login") {
      const user = u.searchParams.get("user") ?? "anon";
      res.writeHead(302, {
        "set-cookie": `user=${encodeURIComponent(user)}; Path=/; Max-Age=86400`,
        location: "/index.html",
      });
      res.end();
      return;
    }
    const rel = u.pathname === "/" ? "index.html" : u.pathname.slice(1);
    const file = path.resolve(SITE, rel);
    if (!file.startsWith(SITE + path.sep)) {
      res.writeHead(403).end();
      return;
    }
    try {
      const body = await fs.readFile(file);
      res.writeHead(200, { "content-type": file.endsWith(".html") ? "text/html; charset=utf-8" : "application/octet-stream" });
      res.end(body);
    } catch {
      res.writeHead(404).end("not found");
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr !== "object") throw new Error("fixture server failed to bind");
  const origin = `http://127.0.0.1:${addr.port}`;
  return {
    url: `${origin}/`,
    origin,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
