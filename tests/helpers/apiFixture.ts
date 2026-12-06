import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";

export interface ApiFixture {
  /** http://127.0.0.1:<port> */
  origin: string;
  port: number;
  /** Requests seen, in order: method and path with query. */
  seen: { method: string; path: string; headers: http.IncomingHttpHeaders; body: string }[];
  close(): Promise<void>;
}

/**
 * A small REST API for API testing: `/echo` returns the request, `/status/<code>`, `/redirect?to=&code=`,
 * `/slow?ms=`, `/big?bytes=&length=0|1`, and `/orders` with create, read and delete. With `tls`, it
 * serves HTTPS with the given key and certificate.
 */
export async function startApiFixture(opts: { tls?: { key: string; cert: string } } = {}): Promise<ApiFixture> {
  const orders = new Map<string, Record<string, unknown>>();
  const seen: ApiFixture["seen"] = [];
  const json = (res: http.ServerResponse, code: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(code, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(body));
  };
  const handler = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const u = new URL(req.url ?? "/", "http://localhost");
    let body = "";
    for await (const chunk of req) body += chunk;
    seen.push({ method: req.method ?? "GET", path: u.pathname + u.search, headers: req.headers, body });
    if (u.pathname === "/echo") return json(res, 200, { method: req.method, path: u.pathname, query: Object.fromEntries(u.searchParams), headers: req.headers, body });
    const st = /^\/status\/(\d{3})$/.exec(u.pathname);
    if (st) return json(res, Number(st[1]), { status: Number(st[1]) });
    if (u.pathname === "/redirect") {
      res.writeHead(Number(u.searchParams.get("code") ?? 302), { location: u.searchParams.get("to") ?? "/echo" });
      return res.end();
    }
    if (u.pathname === "/slow") {
      await new Promise((r) => setTimeout(r, Math.min(Number(u.searchParams.get("ms") ?? 1000), 20_000)));
      return json(res, 200, { slow: true });
    }
    if (u.pathname === "/big") {
      const n = Number(u.searchParams.get("bytes") ?? 1000);
      const buf = Buffer.alloc(n, "a");
      res.writeHead(200, { "content-type": "text/plain", ...(u.searchParams.get("length") === "0" ? {} : { "content-length": String(n) }) });
      return res.end(buf);
    }
    if (u.pathname === "/orders" && req.method === "POST") {
      const id = `ORD-${1001 + orders.size}`;
      const o = { id, state: "draft", ...(JSON.parse(body || "{}") as object) };
      orders.set(id, o);
      return json(res, 201, o, { location: `/orders/${id}` });
    }
    if (u.pathname === "/orders") return json(res, 200, [...orders.values()]);
    const m = /^\/orders\/([^/]+)$/.exec(u.pathname);
    if (m) {
      const o = orders.get(decodeURIComponent(m[1]!));
      if (!o) return json(res, 404, { error: "not found" });
      if (req.method === "DELETE") {
        orders.delete(o.id as string);
        res.writeHead(204);
        return res.end();
      }
      return json(res, 200, o);
    }
    return json(res, 404, { error: "no route" });
  };
  const server = opts.tls ? https.createServer(opts.tls, (q, r) => void handler(q, r)) : http.createServer((q, r) => void handler(q, r));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return {
    origin: `${opts.tls ? "https" : "http"}://127.0.0.1:${port}`,
    port,
    seen,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
