import type { NextFunction, Request, RequestHandler, Response } from "express";

const LOOPBACK_NAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** Parses "host:port" from a Host header or Origin URL host. */
function splitHost(hostHeader: string): { name: string; port: string } | undefined {
  const m = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(hostHeader.toLowerCase());
  return m ? { name: m[1]!, port: m[2] ?? "80" } : undefined;
}

/**
 * Loopback-only Host and Origin validation (§8). Protects MCP and UI/API against DNS rebinding and
 * cross-site requests from web pages. `port()` returns the actually bound port.
 */
export function loopbackGuard(port: () => number): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const host = splitHost(req.headers.host ?? "");
    if (!host || !LOOPBACK_NAMES.has(host.name) || host.port !== String(port())) {
      res.status(403).json({ error: "forbidden host" });
      return;
    }
    const origin = req.headers.origin;
    if (origin !== undefined) {
      let ok = false;
      try {
        const u = new URL(origin);
        const o = splitHost(u.host);
        ok = u.protocol === "http:" && !!o && LOOPBACK_NAMES.has(o.name) && o.port === String(port());
      } catch {
        ok = false;
      }
      if (!ok) {
        res.status(403).json({ error: "forbidden origin" });
        return;
      }
    }
    next();
  };
}

/**
 * Mutating /api requests must be JSON. A page on another site cannot send that to the local server
 * without a CORS preflight, which is never answered, so with the Origin check above a web page cannot
 * change runs (CSRF). This is not authentication: the server is a local tool for the user who starts it.
 */
export function requireJsonMutations(): RequestHandler {
  return (req, res, next) => {
    if (!["GET", "HEAD", "OPTIONS"].includes(req.method) && !(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
      res.status(415).json({ error: "send JSON (Content-Type: application/json)" });
      return;
    }
    next();
  };
}
