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

/** Static fixture application with a few dynamic endpoints for failure and login simulation. */
export async function startFixtureServer(): Promise<FixtureServer> {
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", "http://localhost");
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
