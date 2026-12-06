import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { valueForms } from "../../src/server/api/auth/vault.js";
import { clearSecretValues, leaksBlocked } from "../../src/server/security/index.js";
import { connectClient, startTestApp, type TestClient } from "../helpers/app.js";
import { testConfig } from "../helpers/config.js";

/**
 * The canary test of API testing (plan 004 §15). A hostile API puts a unique canary value in every
 * position where a credential can be: Set-Cookie, a custom token header, the Location query and
 * fragment of a 3xx chain, a token endpoint body, nested JSON fields with and without sensitive names,
 * an echo, an error text and a page that shows the token. A full run goes through the real MCP
 * transport and the UI API. No canary may reach a tool result, the run folder, the report,
 * api-auths.json, the server log or a UI API answer, and the last-line scrub must not have been needed.
 */

const C = {
  clientSecret: "CNRY_CLIENT_SECRET_4kq81",
  access: "CNRY_ACCESS_TOKEN_9vz27x",
  refresh: "CNRY_REFRESH_TOKEN_3mw55",
  idToken: "CNRY_ID_TOKEN_7hd02b",
  tokenBody: "CNRY_TOKEN_BODY_EXTRA_2ls9",
  cookie: "CNRY_SET_COOKIE_6tp41",
  header: "CNRY_TOKEN_HEADER_1xr8",
  locQuery: "CNRY_LOCATION_QUERY_5nb3",
  locFragment: "CNRY_LOCATION_FRAG_8ue6",
  nestedNamed: "CNRY_NESTED_APIKEY_0wy4",
  arrayNamed: "CNRY_ARRAY_SESSION_ID_3pf7",
  marked: "CNRY_SCHEMA_MARKED_9cj1",
  errorText: "CNRY_ERROR_TEXT_BEARER_4ga6",
  agentPassword: "CNRY_AGENT_PASSWORD_2qe0",
  pasted: "CNRY_PASTED_TOKEN_8rm5",
} as const;
const SECRET_ENV = "BT_HOSTILE_CLIENT_SECRET";

interface Hostile {
  origin: string;
  close(): Promise<void>;
}

async function startHostileApi(): Promise<Hostile> {
  const json = (res: http.ServerResponse, code: number, body: unknown, headers: Record<string, string | string[]> = {}) => {
    res.writeHead(code, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(body));
  };
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const u = new URL(req.url ?? "/", "http://x");
      const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
      const signedIn = bearer === C.access || bearer === C.pasted;
      if (u.pathname === "/oauth/token" && req.method === "POST") {
        const f = new URLSearchParams(body);
        if (f.get("client_secret") !== C.clientSecret) return json(res, 401, { error: "invalid_client", error_description: `bad secret ${f.get("client_secret")}` });
        return json(res, 200, { access_token: C.access, refresh_token: C.refresh, id_token: C.idToken, debug: C.tokenBody, token_type: "Bearer", expires_in: 3600 });
      }
      if (u.pathname === "/me") {
        if (!signedIn) return json(res, 401, { error: "unauthorized" });
        return json(
          res,
          200,
          { sub: "hostile-user", access_token: bearer, profile: { nickname: "visible-nick", apiKey: C.nestedNamed, note: C.marked }, items: [{ session_id: C.arrayNamed, label: "visible-label" }] },
          { "set-cookie": [`sid=${C.cookie}; HttpOnly`, "theme=dark"], "x-session-token": C.header, "x-request-id": "visible-req-1" },
        );
      }
      if (u.pathname === "/chain") {
        res.writeHead(302, { location: `/chain2?code=${C.locQuery}#state=${C.locFragment}` });
        return res.end();
      }
      if (u.pathname === "/chain2") {
        res.writeHead(303, { location: "/landing" });
        return res.end();
      }
      if (u.pathname === "/landing") return json(res, 200, { landed: true });
      if (u.pathname === "/fail") {
        res.writeHead(500, { "content-type": "text/plain" });
        return res.end(`upstream failed with Authorization: Bearer ${C.errorText} for ${bearer ?? "nobody"}`);
      }
      if (u.pathname === "/page") {
        res.writeHead(200, { "content-type": "text/html" });
        return res.end(`<html><body><h1>Your token</h1><code>${bearer ?? ""}</code><script>console.log("token", "${bearer ?? ""}")</script></body></html>`);
      }
      if (u.pathname === "/echo") return json(res, 200, { method: req.method, headers: req.headers, body });
      return json(res, 404, { error: "no route" });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return { origin: `http://127.0.0.1:${port}`, close: () => new Promise<void>((r) => server.close(() => r())) };
}

function spec(origin: string): Record<string, unknown> {
  const ok = (schema: Record<string, unknown> = { type: "object" }) => ({ "200": { description: "ok", content: { "application/json": { schema } } } });
  return {
    openapi: "3.0.3",
    info: { title: "Hostile API", version: "1.0.0" },
    servers: [{ url: origin }],
    security: [{ cc: [] }],
    paths: {
      "/oauth/token": { post: { operationId: "token", security: [], requestBody: { content: { "application/x-www-form-urlencoded": { schema: { type: "object" } } } }, responses: ok() } },
      "/me": {
        get: {
          operationId: "getMe",
          responses: ok({
            type: "object",
            properties: {
              sub: { type: "string" },
              access_token: { type: "string" },
              profile: { type: "object", properties: { nickname: { type: "string" }, apiKey: { type: "string" }, note: { type: "string", "x-sensitive": true } } },
              items: { type: "array", items: { $ref: "#/components/schemas/Item" } },
            },
          }),
        },
      },
      "/chain": { get: { operationId: "chain", security: [], responses: ok() } },
      "/fail": { get: { operationId: "fail", responses: { "500": { description: "error" } } } },
      "/page": { get: { operationId: "page", responses: { "200": { description: "html", content: { "text/html": { schema: { type: "string" } } } } } } },
      "/echo": {
        post: {
          operationId: "echo",
          requestBody: { content: { "application/json": { schema: { type: "object", properties: { password: { type: "string", format: "password" }, note: { type: "string" } } } } } },
          responses: ok(),
        },
      },
    },
    components: {
      securitySchemes: { cc: { type: "oauth2", flows: { clientCredentials: { tokenUrl: `${origin}/oauth/token`, scopes: {} } } } },
      schemas: { Item: { type: "object", properties: { session_id: { type: "string" }, label: { type: "string" } } } },
    },
  };
}

/** Every file under a directory, recursively, as text. */
function allText(dir: string): string {
  let out = "";
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out += allText(p);
    else if (!/\.(png|jpe?g|webp)$/.test(e.name)) out += `\n--- ${p}\n${fs.readFileSync(p, "utf8")}`;
  }
  return out;
}

describe("API security end to end: canaries", () => {
  let fx: Hostile;
  let app: App;
  let c: TestClient;
  let run: string;
  let leaksBefore: number;
  const logs: string[] = [];
  const results: string[] = [];
  const answers: string[] = [];

  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await c.call(name, args);
    results.push(JSON.stringify(r));
    return r;
  };
  const req = (args: Record<string, unknown>) => call("api_request", { run, spec: "hostile", ...args });
  const ui = async (p: string, body?: unknown) => {
    const res = await fetch(`${app.url}api/${p}`, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const text = await res.text();
    answers.push(text);
    return { status: res.status, text, body: (text.startsWith("{") ? JSON.parse(text) : {}) as Record<string, any> };
  };

  beforeAll(async () => {
    process.env[SECRET_ENV] = C.clientSecret;
    fx = await startHostileApi();
    const config = testConfig({ secretEnv: [SECRET_ENV], policy: { allowedDomains: ["127.0.0.1"] }, api: { tokenUrls: [`${fx.origin}/oauth/token`] } });
    fs.mkdirSync(path.join(config.baseDir, "specs"), { recursive: true });
    fs.writeFileSync(path.join(config.baseDir, "specs", "hostile.json"), JSON.stringify(spec(fx.origin)));
    leaksBefore = leaksBlocked();
    app = await startTestApp(config, { log: (m: string) => logs.push(m) });
    c = await connectClient(app, { run: false });
    run = (await call("test_run_start", { name: "Hostile API", suite: "API security", mode: "autonomous" })).run;
    expect((await call("api_spec_load", { run, source: "specs/hostile.json", name: "hostile" })).status).toBe("OK");
    app.auths.store.put({ origin: fx.origin, name: "cc", way: "env", schemes: ["cc"], env: { kind: "clientCredentials", var: SECRET_ENV, clientId: "hostile-client", tokenUrl: `${fx.origin}/oauth/token` } });
  });
  afterAll(async () => {
    await c.close();
    await app.shutdown();
    await fx.close();
    delete process.env[SECRET_ENV];
    clearSecretValues();
  });

  it("runs the hostile API through every API tool", async () => {
    await call("test_run_event", { run, type: "plan", plan: "# Plan", cases: [{ id: "TC-01", title: "Hostile API" }] });
    await call("test_run_event", { run, type: "case_start", caseId: "TC-01" });
    expect((await call("api_operations", { run, spec: "hostile" })).status).toBe("OK");
    expect((await call("api_operation", { run, spec: "hostile", operation: "getMe" })).status).toBe("OK");

    const me = await req({
      operation: "getMe",
      auth: "cc",
      expect: [
        { check: "status", expected: 200 },
        { check: "equals-credential", path: "/access_token", expected: "cc" },
        { check: "equals-credential", path: "/profile/apiKey", expected: "cc" },
        { check: "equals", path: "/profile/note", expected: "a guess" },
        { check: "exists", path: "/items/0/session_id" },
        { check: "equals", path: "/profile/nickname", expected: "visible-nick" },
      ],
    });
    expect(me).toMatchObject({ status: "FAILED", http: 200 });
    const checks = (me.checks ?? me.assertions) as { result?: string; pass?: boolean; passed?: boolean }[];
    const outcome = (x: { result?: string; pass?: boolean; passed?: boolean }) => x.result ?? (x.pass ?? x.passed ? "PASS" : "FAIL");
    expect(checks.map(outcome)).toEqual(["PASS", "PASS", "FAIL", "FAIL", "PASS", "PASS"]);
    const shown = JSON.stringify(me);
    expect(shown).toContain("visible-nick");
    expect(shown).toContain("visible-req-1");

    expect(await call("api_assert", { run, operation: "getMe", expect: [{ check: "equals-credential", path: "/access_token", expected: "cc" }] })).toMatchObject({ status: "OK" });
    expect(await call("api_capture", { run, name: "session", path: "/access_token", operation: "getMe" })).toMatchObject({ status: "OK" });
    expect((await call("api_capture", { run, name: "nick", path: "/profile/nickname", operation: "getMe" })).status).toBe("OK");

    const chain = await req({ operation: "chain" });
    expect(chain.status).toBe("OK");
    expect(JSON.stringify(chain)).toContain("landed");

    expect((await req({ operation: "fail", auth: "cc" })).http).toBe(500);
    expect((await req({ operation: "page", auth: "cc" })).http).toBe(200);

    const echo = await req({ operation: "echo", auth: "cc", body: { password: C.agentPassword, note: "hello" } });
    expect(echo.status).toBe("OK");
    expect(JSON.stringify(echo)).toContain("hello");
    expect(await req({ operation: "echo", body: { note: { var: "session" } } })).toMatchObject({ status: "OK" });

    const token = await req({ operation: "token", bodyType: "form", body: { grant_type: "client_credentials", client_id: "hostile-client", client_secret: { secret: SECRET_ENV } } });
    expect(token).toMatchObject({ status: "OK", http: 200 });

    expect((await call("api_auth_status", { run })).status).toBe("OK");
    await call("test_run_event", { run, type: "case_result", caseId: "TC-01", result: "PASS", summary: "hostile API handled" });
  });

  it("the Authenticate panel takes a pasted token and tests it", async () => {
    expect((await ui("auths", { origin: fx.origin, name: "pasted", way: "paste", schemes: ["cc"] })).status).toBe(200);
    expect((await ui("auths/paste", { origin: fx.origin, name: "pasted", value: C.pasted })).status).toBe(200);
    const t = await ui("auths/test", { origin: fx.origin, name: "pasted" });
    expect(t.body.check).toMatchObject({ status: 200, subject: "hostile-user" });
    expect((await req({ operation: "getMe", auth: "pasted" })).http).toBe(200);
  });

  it("finishes the run with a report", async () => {
    await call("test_run_finish", { run, outcome: "done" });
    expect((await call("test_run_report", { run, json: true })).status).not.toBe("ERROR");
    for (const p of ["runs", `runs/${run}`, `runs/${run}/events`, `runs/${run}/report`, "auths"]) {
      const r = await ui(p);
      expect(r.status, p).toBe(200);
    }
  });

  it("no canary is in a tool result, the run folder, the report, api-auths.json, the server log or a UI API answer", () => {
    const places: Record<string, string> = {
      "tool results": results.join("\n"),
      "run folder": allText(app.runs.store.runDir(run)),
      "api-auths.json": fs.readFileSync(path.join(app.config.dataDir, "api-auths.json"), "utf8"),
      "server log": logs.join("\n"),
      "UI API": answers.join("\n"),
    };
    expect(places["run folder"]).toMatch(/report/i);
    const found: string[] = [];
    for (const [name, value] of Object.entries(C))
      for (const form of valueForms(value)) for (const [where, text] of Object.entries(places)) if (text.includes(form)) found.push(`${name} (${form === value ? "plain" : form}) in ${where}: …${text.slice(Math.max(0, text.lastIndexOf("\n--- ", text.indexOf(form))), text.lastIndexOf("\n--- ", text.indexOf(form)) + 120)}… ${text.slice(text.indexOf(form) - 80, text.indexOf(form) + 40)}`);
    expect(found).toEqual([]);
  });

  it("the structured filters caught every canary: LEAK_BLOCKED stayed at 0", () => {
    expect(leaksBlocked() - leaksBefore).toBe(0);
    expect(logs.filter((l) => l.includes("LEAK_BLOCKED"))).toEqual([]);
  });
});
