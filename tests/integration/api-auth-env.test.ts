import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import type { AppConfig } from "../../src/server/config/index.js";
import { clearSecretValues } from "../../src/server/security/index.js";
import { connectClient, startTestApp, type TestClient } from "../helpers/app.js";
import { FIXTURE_CLIENT, startApiFixture, type ApiFixture } from "../helpers/apiFixture.js";
import { testConfig } from "../helpers/config.js";

const FIXTURES = path.resolve(import.meta.dirname, "../fixtures/api");
const ENV = { BT_FX_BEARER: FIXTURE_CLIENT.bearer, BT_FX_KEY: FIXTURE_CLIENT.apiKey, BT_FX_PASS: FIXTURE_CLIENT.password, BT_FX_SECRET: FIXTURE_CLIENT.secret };
const VALUES = Object.values(ENV);

/** Plan 004 §6.2, §6.3: the env way with each kind, against the fixture API. */
describe("API auths: the env way", () => {
  let config: AppConfig;
  let app: App;
  let c: TestClient;
  let fx: ApiFixture;
  let run: string;
  const me = (auth?: string) => c.call("api_request", { run, spec: "fixture-api", server: fx.origin, operation: "getMe", ...(auth ? { auth } : {}) });
  const put = (d: Record<string, unknown>) => app.auths.store.put({ origin: fx.origin, way: "env", ...d });

  beforeAll(async () => {
    Object.assign(process.env, ENV);
    fx = await startApiFixture();
    config = testConfig({ secretEnv: Object.keys(ENV), policy: { allowedDomains: ["127.0.0.1"] }, api: { tokenUrls: [] } });
    fs.cpSync(FIXTURES, path.join(config.baseDir, "specs"), { recursive: true });
    app = await startTestApp(config);
    c = await connectClient(app, { run: false });
    run = (await c.call("test_run_start", { name: "Auth env", suite: "API", mode: "autonomous" })).run;
    await c.call("api_spec_load", { run, source: "specs/fixture-api.yaml" });
    put({ name: "bearer", schemes: ["bearerAuth"], env: { kind: "bearer", var: "BT_FX_BEARER" } });
    put({ name: "key", schemes: ["apiKeyAuth"], env: { kind: "apiKey", var: "BT_FX_KEY" } });
    put({ name: "qkey", schemes: ["queryKey"], env: { kind: "apiKey", var: "BT_FX_KEY" } });
    put({ name: "basic", schemes: ["basicAuth"], env: { kind: "basic", user: FIXTURE_CLIENT.user, var: "BT_FX_PASS" } });
    put({ name: "client", schemes: ["bearerAuth"], env: { kind: "clientCredentials", clientId: FIXTURE_CLIENT.id, var: "BT_FX_SECRET", tokenUrl: `${fx.origin}/token`, scopes: ["orders"] } });
  });
  afterAll(async () => {
    await c.close();
    await app.shutdown();
    await fx.close();
    for (const k of Object.keys(ENV)) delete process.env[k];
    clearSecretValues();
  });

  it("each env kind authenticates; no value in results, events, evidence or api-auths.json", async () => {
    expect(await me()).toMatchObject({ status: "OK", http: 401 });
    expect(await me("bearer")).toMatchObject({ http: 200, body: { sub: "bearer-user" } });
    expect(await me("key")).toMatchObject({ http: 200, body: { sub: "key-user" } });
    expect(await me("qkey")).toMatchObject({ http: 200, body: { sub: "key-user" } });
    expect(await me("basic")).toMatchObject({ http: 200, body: { sub: FIXTURE_CLIENT.user } });
    const cc = await me("client");
    expect(cc).toMatchObject({ http: 200, body: { sub: "bearer-user" } });
    // The fixture echoes the token: the result has it scrubbed.
    expect(JSON.stringify(cc)).not.toMatch(/cc-1-z{12}/);
    expect(fx.seen.filter((r) => r.path === "/token")).toHaveLength(1);
    await me("client");
    expect(fx.seen.filter((r) => r.path === "/token")).toHaveLength(1);
    expect(fx.seen.find((r) => r.path.startsWith("/me?key="))?.path).toBe(`/me?key=${FIXTURE_CLIENT.apiKey}`);

    const st = await c.call("api_auth_status", { run });
    expect(st.auths.map((x: { name: string; state: string }) => `${x.name}:${x.state}`).sort()).toEqual(["basic:valid", "bearer:valid", "client:valid", "key:valid", "qkey:valid"]);
    expect(st.auths.find((x: { name: string }) => x.name === "client")).toMatchObject({ scope: "orders", expiresAt: expect.any(String) });
    const op = await c.call("api_operation", { spec: "fixture-api", operation: "getMe", run });
    expect(op.auths.sort()).toEqual(["basic", "bearer", "client", "key", "qkey"]);

    const events = app.runs.store.events(run).filter((e) => e.tool === "api_request");
    expect(events.map((e) => (e.data?.http as { auth?: string }).auth)).toEqual([undefined, "bearer", "key", "qkey", "basic", "client", "client"]);
    const files: string[] = [];
    const walk = (d: string) => fs.readdirSync(d, { withFileTypes: true }).forEach((f) => (f.isDirectory() ? walk(path.join(d, f.name)) : files.push(path.join(d, f.name))));
    walk(app.runs.store.runDir(run));
    const all = files.map((f) => fs.readFileSync(f, "utf8")).join("\n") + fs.readFileSync(path.join(config.dataDir, "api-auths.json"), "utf8");
    for (const v of [...VALUES, Buffer.from(`${FIXTURE_CLIENT.user}:${FIXTURE_CLIENT.password}`).toString("base64"), "cc-1-zzzzzzzzzzzz"]) expect(all).not.toContain(v);
    const ev = JSON.parse(fs.readFileSync(path.join(app.runs.store.runDir(run), events[1]!.evidence![0]!), "utf8"));
    expect(ev.request.headers.Authorization).toBe("Bearer ••••");
  });

  it("refuses a credential header the auth sets, an unknown auth, a missing variable and a token URL outside the policy", async () => {
    expect(await c.call("api_request", { run, spec: "fixture-api", server: fx.origin, operation: "getMe", auth: "key", headers: { "x-api-key": "mine-1234" } })).toMatchObject({ status: "BLOCKED", code: "CREDENTIAL_HEADER" });
    expect(await me("nobody")).toMatchObject({ status: "ERROR", code: "UNKNOWN_AUTH" });
    delete process.env.BT_FX_PASS;
    app.vault.forget(fx.origin, "basic");
    expect(await me("basic")).toMatchObject({ status: "BLOCKED", code: "ENV_MISSING", reason: "AUTH_REQUIRED" });
    process.env.BT_FX_PASS = ENV.BT_FX_PASS;
    put({ name: "far", env: { kind: "clientCredentials", clientId: FIXTURE_CLIENT.id, var: "BT_FX_SECRET", tokenUrl: `http://localhost:${fx.port}/token` } });
    const before = fx.seen.length;
    expect(await me("far")).toMatchObject({ status: "BLOCKED", code: "TOKEN_URL_NOT_ALLOWED", reason: "POLICY" });
    expect(fx.seen.length).toBe(before);
    expect(app.vault.status(fx.origin, "far")).toMatchObject({ state: "failed" });
  });

  it("api.tokenUrls allows a token URL outside the domains; a refused client is failed without the body", async () => {
    app.config.api.tokenUrls.push(`http://localhost:${fx.port}/token`);
    app.vault.forget(fx.origin, "far");
    expect(await me("far")).toMatchObject({ http: 200 });
    put({ name: "wrong", env: { kind: "clientCredentials", clientId: "other", var: "BT_FX_SECRET", tokenUrl: `${fx.origin}/token` } });
    const r = await me("wrong");
    expect(r).toMatchObject({ status: "BLOCKED", code: "TOKEN_REQUEST_FAILED" });
    expect(JSON.stringify(r)).not.toContain("invalid_client");
  });

  it("a response from an auth's token endpoint is a credential as a whole", async () => {
    const r = await c.call("api_request", { run, method: "POST", path: `${fx.origin}/token`, bodyType: "form", body: { grant_type: "client_credentials", client_id: FIXTURE_CLIENT.id, client_secret: { var: "nope" } } }).catch((e) => e);
    expect(r).toMatchObject({ status: "ERROR", code: "UNKNOWN_VARIABLE" });
    const ok = await c.call("api_request", { run, method: "POST", path: `${fx.origin}/token`, bodyType: "form", body: { grant_type: "client_credentials", client_id: FIXTURE_CLIENT.id, client_secret: "cs-FIXTURE-SECRET-1" } });
    expect(ok).toMatchObject({ http: 200, body: { credentials: "[REDACTED]" } });
    const e = app.runs.store.events(run).filter((x) => x.tool === "api_request").pop()!;
    const file = fs.readFileSync(path.join(app.runs.store.runDir(run), e.evidence![0]!), "utf8");
    expect(JSON.parse(file).response.body).toEqual({ credentials: "[REDACTED]" });
    expect(file).not.toMatch(/cc-\d+-z{12}/);
  });

  it("refreshes a client-credentials token before expiry", async () => {
    put({ name: "short", env: { kind: "clientCredentials", clientId: FIXTURE_CLIENT.id, var: "BT_FX_SECRET", tokenUrl: `${fx.origin}/token?expires_in=30` } });
    const n = () => fx.seen.filter((r) => r.path.startsWith("/token")).length;
    const before = n();
    await me("short");
    await me("short");
    expect(n()).toBe(before + 2);
  });
});
