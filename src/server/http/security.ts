import type { NextFunction, Request, RequestHandler, Response } from "express";
import { safeEqual } from "./secrets.js";

const LOOPBACK_NAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** Parses "host:port" from a Host header or Origin URL host. */
function splitHost(hostHeader: string): { name: string; port: string } | undefined {
  const m = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(hostHeader.toLowerCase());
  return m ? { name: m[1]!, port: m[2] ?? "80" } : undefined;
}

/**
 * Loopback-only Host and Origin validation (§8). Protects MCP and UI/API against DNS rebinding and
 * cross-site requests. `port()` returns the actually bound port.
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

/** Bearer token check for the MCP endpoint (decision D2). */
export function requireBearer(token: string): RequestHandler {
  return (req, res, next) => {
    const auth = req.headers.authorization ?? "";
    const m = /^Bearer\s+(.+)$/i.exec(auth);
    if (!m || !safeEqual(m[1]!.trim(), token)) {
      res.status(401).set("WWW-Authenticate", "Bearer").json({ error: "missing or invalid MCP bearer token" });
      return;
    }
    next();
  };
}

export const UI_COOKIE = "bt_ui";
export const UI_HEADER = "x-ui-token";

function readCookie(req: Request, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return undefined;
}

/**
 * UI/API protection: every /api request needs the SameSite=Strict UI cookie; mutating requests also
 * need the same secret in the x-ui-token header (double submit, CSRF protection).
 */
export function requireUiSecret(secret: string): RequestHandler {
  return (req, res, next) => {
    const cookie = readCookie(req, UI_COOKIE);
    if (!cookie || !safeEqual(cookie, secret)) {
      res.status(401).json({ error: "missing UI session; reload the UI page" });
      return;
    }
    if (!["GET", "HEAD", "OPTIONS"].includes(req.method)) {
      const header = req.headers[UI_HEADER];
      if (typeof header !== "string" || !safeEqual(header, secret)) {
        res.status(403).json({ error: "missing or invalid CSRF token" });
        return;
      }
    }
    next();
  };
}

export function uiCookieHeader(secret: string): string {
  return `${UI_COOKIE}=${encodeURIComponent(secret)}; Path=/; HttpOnly; SameSite=Strict`;
}
