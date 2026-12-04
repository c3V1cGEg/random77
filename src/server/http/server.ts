import express, { type Express, type Router } from "express";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { loopbackGuard, requireBearer, requireUiSecret, uiCookieHeader, UI_HEADER } from "./security.js";

export interface HttpServerOptions {
  host: string;
  port: number;
  uiDir: string;
  uiSecret: string;
  mcpToken: string;
  /** Mounted at /mcp behind loopback and bearer checks. */
  mcpRouter?: Router;
  /** Mounted at /api behind loopback and UI-secret checks. */
  apiRouter?: Router;
  log?: (msg: string) => void;
}

export interface RunningHttpServer {
  app: Express;
  server: http.Server;
  url: string;
  port: number;
  close(): Promise<void>;
}

function escapeAttr(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** Single loopback-only HTTP server for MCP, the local API and the bundled React UI (§2, §8). */
export async function startHttpServer(opts: HttpServerOptions): Promise<RunningHttpServer> {
  let boundPort = opts.port;
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", false);
  app.use(loopbackGuard(() => boundPort));
  app.use((_req, res, next) => {
    res.set("X-Content-Type-Options", "nosniff");
    res.set("Referrer-Policy", "no-referrer");
    res.set("X-Frame-Options", "DENY");
    next();
  });

  if (opts.mcpRouter) app.use("/mcp", requireBearer(opts.mcpToken), opts.mcpRouter);
  if (opts.apiRouter) app.use("/api", requireUiSecret(opts.uiSecret), express.json({ limit: "256kb" }), opts.apiRouter);
  app.use("/api", (_req, res) => res.status(404).json({ error: "not found" }));

  const indexFile = path.join(opts.uiDir, "index.html");
  const sendIndex = (_req: express.Request, res: express.Response) => {
    if (!fs.existsSync(indexFile)) {
      res.status(503).type("text/plain").send("UI bundle not built; run `npm run build`.");
      return;
    }
    const html = fs
      .readFileSync(indexFile, "utf8")
      .replace("</head>", `<meta name="bt-ui-token" content="${escapeAttr(opts.uiSecret)}" data-header="${UI_HEADER}"></head>`);
    res.set("Set-Cookie", uiCookieHeader(opts.uiSecret));
    res.set("Cache-Control", "no-store");
    res.set("Content-Security-Policy", "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'");
    res.type("html").send(html);
  };
  app.get("/", sendIndex);
  app.get("/index.html", sendIndex);
  app.use(express.static(opts.uiDir, { index: false }));
  // Client-side routes (suites/runs) fall back to the UI shell.
  app.get(/^\/(suites|runs)(\/.*)?$/, sendIndex);

  const server = http.createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, opts.host, () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr !== "object") throw new Error("HTTP server failed to bind");
  boundPort = addr.port;
  const hostForUrl = opts.host === "::1" ? "[::1]" : opts.host;
  const url = `http://${hostForUrl}:${boundPort}/`;
  return {
    app,
    server,
    url,
    port: boundPort,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
