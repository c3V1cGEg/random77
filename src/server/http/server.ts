import express, { type Express, type Router } from "express";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { UI_ROUTE } from "../../shared/routes.js";
import { loopbackGuard, requireJsonMutations } from "./security.js";

export interface HttpServerOptions {
  host: string;
  port: number;
  uiDir: string;
  /** Mounted at /mcp behind the loopback checks. */
  mcpRouter?: Router;
  /** Mounted at /api behind the loopback checks; mutations must be JSON. */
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

  if (opts.mcpRouter) app.use("/mcp", opts.mcpRouter);
  if (opts.apiRouter) app.use("/api", requireJsonMutations(), express.json({ limit: "256kb" }), opts.apiRouter);
  app.use("/api", (_req, res) => res.status(404).json({ error: "not found" }));
  // A body that is not valid JSON: the parser's message quotes the body, which can hold a pasted value.
  app.use("/api", (err: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (res.headersSent) return next(err);
    const status = typeof (err as { status?: unknown }).status === "number" ? (err as { status: number }).status : 500;
    res.status(status >= 400 && status < 600 ? status : 500).json({ error: status === 413 ? "body too large" : status < 500 ? "invalid JSON body" : "internal error" });
  });

  const indexFile = path.join(opts.uiDir, "index.html");
  const sendIndex = (_req: express.Request, res: express.Response) => {
    if (!fs.existsSync(indexFile)) {
      res.status(503).type("text/plain").send("UI bundle not built; run `npm run build`.");
      return;
    }
    const html = fs.readFileSync(indexFile, "utf8");
    res.set("Cache-Control", "no-store");
    res.set("Content-Security-Policy", "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'");
    res.type("html").send(html);
  };
  app.get("/", sendIndex);
  app.get("/index.html", sendIndex);
  app.use(express.static(opts.uiDir, { index: false }));
  app.get(UI_ROUTE, sendIndex);
  // Any other page a browser asks for: the UI shell with 404, so the UI shows "Page not found".
  app.use((req, res, next) => {
    if ((req.method !== "GET" && req.method !== "HEAD") || path.extname(req.path) || !req.accepts("html")) return next();
    res.status(404);
    sendIndex(req, res);
  });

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
