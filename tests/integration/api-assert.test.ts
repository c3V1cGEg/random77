import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { clearSecretValues } from "../../src/server/security/index.js";
import { connectClient, startTestApp, type TestClient } from "../helpers/app.js";
import { FIXTURE_CLIENT, startApiFixture, type ApiFixture } from "../helpers/apiFixture.js";
import { testConfig } from "../helpers/config.js";

const FIXTURES = path.resolve(import.meta.dirname, "../fixtures/api");
const ENV = { BT_AS_BEARER: FIXTURE_CLIENT.bearer, BT_AS_KEY: FIXTURE_CLIENT.apiKey };
const HIDDEN = [FIXTURE_CLIENT.password, "rc-FIXTURE-RECOVERY-1", "sc-HIDDEN-CLAIM-1", FIXTURE_CLIENT.bearer];

/** Plan 004 §6.6: server-side checks; sensitive fields give only the outcome. */
describe("API checks on the server", () => {
  let app: App;
  let c: TestClient;
  let fx: ApiFixture;
  let run: string;
  const req = (args: Record<string, unknown>) => c.call("api_request", { run, spec: "fixture-api", server: fx.origin, ...args });
  const login = (expect: unknown[] = []) => req({ operation: "login", body: { user: FIXTURE_CLIENT.user, password: FIXTURE_CLIENT.password }, expect });
  const assertOn = (expect: unknown[], operation?: string) => c.call("api_assert", { run, expect, ...(operation ? { operation } : {}) });
  const noLeak = (v: unknown) => {
    const s = JSON.stringify(v);
    for (const h of HIDDEN) expect(s).not.toContain(h);
  };

  beforeAll(async () => {
    Object.assign(process.env, ENV);
    fx = await startApiFixture();
    const config = testConfig({ secretEnv: Object.keys(ENV), policy: { allowedDomains: ["127.0.0.1"] }, api: { tokenUrls: [] } });
    fs.cpSync(FIXTURES, path.join(config.baseDir, "specs"), { recursive: true });
    app = await startTestApp(config);
    c = await connectClient(app, { run: false });
    await c.call("tools_enable", { toolsets: ["api"] }).catch(() => undefined);
    run = (await c.call("test_run_start", { name: "Checks", suite: "API", mode: "autonomous" })).run;
    await c.call("api_spec_load", { run, source: "specs/fixture-api.yaml" });
    app.auths.store.put({ origin: fx.origin, way: "env", name: "approver", schemes: ["bearerAuth"], env: { kind: "bearer", var: "BT_AS_BEARER" } });
    app.auths.store.put({ origin: fx.origin, way: "env", name: "key", schemes: ["apiKeyAuth"], env: { kind: "apiKey", var: "BT_AS_KEY" } });
  });
  afterAll(async () => {
    await c.close();
    await app.shutdown();
    await fx.close();
    for (const k of Object.keys(ENV)) delete process.env[k];
    clearSecretValues();
  });

  it("exists, not-exists, matches and length on a sensitive and a normal field", async () => {
    const r = await login([
      { check: "exists", path: "/session" },
      { check: "exists", path: "/recovery" },
      { check: "not-exists", path: "/password" },
      { check: "matches", path: "/session", format: "jwt" },
      { check: "matches", path: "/user", pattern: "^an" },
      { check: "length", path: "/recovery", op: "gt", expected: 100 },
      { check: "length", path: "/user", op: "eq", expected: 9 },
      { check: "equals", path: "/recovery", expected: "nope" },
    ]);
    expect(r.http).toBe(200);
    expect(r.body).toMatchObject({ session: "[REDACTED]", recovery: "[REDACTED]", user: "ann" });
    const by = (p: string, k: string) => r.checks.find((x: { path?: string; check: string }) => x.path === p && x.check === k);
    expect(r.checks.slice(0, 5).every((x: { passed: boolean }) => x.passed)).toBe(true);
    expect(by("/recovery", "length")).toEqual({ check: "length", path: "/recovery", passed: false, expected: "gt 100", sensitive: true });
    expect(by("/user", "length")).toMatchObject({ passed: false, actual: 3 });
    expect(by("/recovery", "equals")).toEqual({ check: "equals", path: "/recovery", passed: false, sensitive: true });
    noLeak(r);
    noLeak(app.runs.store.events(run));
  });

  it("jwt-claim reads the claims of a sensitive token", async () => {
    const r = await assertOn([
      { check: "jwt-claim", path: "/session", claim: "exp", op: "gt", expected: "now" },
      { check: "jwt-claim", path: "/session", claim: "scope", op: "contains", expected: "orders" },
      { check: "jwt-claim", path: "/session", claim: "sub", expected: "bob" },
      { check: "jwt-claim", path: "/session", claim: "secret_claim", expected: "x" },
      { check: "jwt-claim", path: "/user", claim: "sub" },
    ]);
    expect(r).toMatchObject({ status: "FAILED", response: "POST /login", http: 200 });
    expect(r.checks.map((x: { passed: boolean }) => x.passed)).toEqual([true, true, false, false, false]);
    expect(r.checks[2]).toMatchObject({ actual: "ann", sensitive: true });
    expect(r.checks[3].actual).toBeUndefined();
    expect(r.checks[4].error).toBe("the value is not a JWT");
    noLeak(r);
    noLeak(app.runs.store.events(run));
    const ev = app.runs.store.events(run).filter((e) => e.tool === "api_assert" && e.type === "assertion");
    expect(ev).toHaveLength(5);
  });

  it("equals-credential compares with an auth's value, by name or header", async () => {
    await req({ operation: "getMe", auth: "approver" });
    const r = await assertOn([
      { check: "equals-credential", path: "/token_echo", expected: "approver" },
      { check: "equals-credential", path: "/token_echo", expected: "key" },
      { check: "equals-credential", path: "/sub", expected: "approver" },
    ]);
    expect(r.checks).toEqual([
      { check: "equals-credential", path: "/token_echo", passed: true, expected: "approver", sensitive: true },
      { check: "equals-credential", path: "/token_echo", passed: false, expected: "key", sensitive: true },
      { check: "equals-credential", path: "/sub", passed: false, expected: "approver", sensitive: true },
    ]);
    expect((await assertOn([{ check: "equals-credential", path: "/x", expected: "nope" }])).code).toBe("UNKNOWN_AUTH");
    noLeak(r);
    noLeak(app.runs.store.events(run));
  });

  it("api_assert picks an operation's last response, and refuses without one", async () => {
    expect(await assertOn([{ check: "status", expected: 200 }], "login")).toMatchObject({ status: "OK", response: "POST /login" });
    expect(await assertOn([{ check: "status", expected: 200 }], "post /login")).toMatchObject({ response: "POST /login" });
    expect(await assertOn([{ check: "status", expected: 200 }], "deleteOrder")).toMatchObject({ status: "ERROR", code: "NO_RESPONSE" });
    expect(await assertOn([{ check: "jwt-claim", claim: "sub" }])).toMatchObject({ code: "BAD_CHECK" });
  });

  it("the kept responses go when the run ends", async () => {
    app.runs.control(run, "stop");
    const r = await assertOn([{ check: "status", expected: 200 }]);
    expect(r).toMatchObject({ status: "ERROR", code: "NO_RESPONSE" });
  });
});
