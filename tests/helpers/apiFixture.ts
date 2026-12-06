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

/** Credentials the fixture accepts: `/token` (client credentials) and `/me`. */
export const FIXTURE_CLIENT = { id: "fixture-client", secret: "cs-FIXTURE-SECRET-1", bearer: "br-FIXTURE-BEARER-1", apiKey: "ak-FIXTURE-KEY-1", user: "ann", password: "pw-FIXTURE-PASS-1" };

/**
 * A small REST API for API testing: `/echo` returns the request, `/status/<code>`, `/redirect?to=&code=`,
 * `/slow?ms=`, `/big?bytes=&length=0|1`, `/token`, `/me`, `/login` (a JWT and a schema-marked field), and `/orders` with create, read and delete. With `tls`, it
 * serves HTTPS with the given key and certificate.
 */
export async function startApiFixture(opts: { tls?: { key: string; cert: string } } = {}): Promise<ApiFixture> {
  const orders = new Map<string, Record<string, unknown>>();
  const issued = new Set<string>();
  let tokens = 0;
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
    if (u.pathname === "/token" && req.method === "POST") {
      const f = new URLSearchParams(body);
      if (f.get("grant_type") !== "client_credentials" || f.get("client_id") !== FIXTURE_CLIENT.id || f.get("client_secret") !== FIXTURE_CLIENT.secret) return json(res, 401, { error: "invalid_client" });
      tokens++;
      const t = `cc-${tokens}-${"z".repeat(12)}`;
      issued.add(t);
      return json(res, 200, { access_token: t, token_type: "Bearer", expires_in: Number(u.searchParams.get("expires_in") ?? 3600), scope: f.get("scope") ?? "" });
    }
    if (u.pathname === "/me") {
      const auth = req.headers.authorization ?? "";
      const bearer = /^Bearer (.+)$/.exec(auth)?.[1];
      const basic = /^Basic (.+)$/.exec(auth)?.[1];
      const who =
        bearer && (issued.has(bearer) || bearer === FIXTURE_CLIENT.bearer)
          ? "bearer-user"
          : req.headers["x-api-key"] === FIXTURE_CLIENT.apiKey || u.searchParams.get("key") === FIXTURE_CLIENT.apiKey
            ? "key-user"
            : basic && Buffer.from(basic, "base64").toString() === `${FIXTURE_CLIENT.user}:${FIXTURE_CLIENT.password}`
              ? FIXTURE_CLIENT.user
              : undefined;
      return who ? json(res, 200, { sub: who, token_echo: bearer ?? null }) : json(res, 401, { error: "unauthorized" });
    }
    if (u.pathname === "/login" && req.method === "POST") {
      const b = body ? JSON.parse(body) : {};
      if (b.user !== FIXTURE_CLIENT.user || b.password !== FIXTURE_CLIENT.password) return json(res, 401, { error: "invalid_login" });
      const exp = Math.floor(Date.now() / 1000) + 600;
      const session = fixtureJwt({ sub: FIXTURE_CLIENT.user, scope: "orders read", exp, secret_claim: "sc-HIDDEN-CLAIM-1" });
      issued.add(session);
      return json(res, 200, { session, recovery: "rc-FIXTURE-RECOVERY-1", user: FIXTURE_CLIENT.user, expires: exp });
    }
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

/** An unsigned JWT for the fixture: header, claims and an empty signature. */
export function fixtureJwt(claims: Record<string, unknown>): string {
  const b = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  return `${b({ alg: "none", typ: "JWT" })}.${b(claims)}.`;
}
