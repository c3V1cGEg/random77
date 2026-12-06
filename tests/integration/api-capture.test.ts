import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { clearSecretValues, isSecretRegistered } from "../../src/server/security/index.js";
import { connectClient, startTestApp, type TestClient } from "../helpers/app.js";
import { FIXTURE_CLIENT, fixtureJwt, startApiFixture, type ApiFixture } from "../helpers/apiFixture.js";
import { testConfig } from "../helpers/config.js";
import { startFixtureServer } from "../helpers/fixtureServer.js";

const FIXTURES = path.resolve(import.meta.dirname, "../fixtures/api");

/** Plan 004 §6.7: a login endpoint, a sealed token, and its use in the next request. */
describe("api_capture and sealed variables", () => {
  let app: App;
  let c: TestClient;
  let fx: ApiFixture;
  let run: string;
  const req = (args: Record<string, unknown>) => c.call("api_request", { run, spec: "fixture-api", server: fx.origin, ...args });
  const capture = (args: Record<string, unknown>) => c.call("api_capture", { run, ...args });

  beforeAll(async () => {
    fx = await startApiFixture();
    const config = testConfig({ policy: { allowedDomains: ["127.0.0.1"] }, api: { tokenUrls: [] } });
    fs.cpSync(FIXTURES, path.join(config.baseDir, "specs"), { recursive: true });
    app = await startTestApp(config);
    c = await connectClient(app, { run: false });
    run = (await c.call("test_run_start", { name: "Captures", suite: "API", mode: "autonomous" })).run;
    await c.call("api_spec_load", { run, source: "specs/fixture-api.yaml" });
  });
  afterAll(async () => {
    await c.close();
    await app.shutdown();
    await fx.close();
    clearSecretValues();
  });

  it("a login token is sealed, used as a var and as an auth, and never shown", async () => {
    expect((await req({ operation: "login", body: { user: FIXTURE_CLIENT.user, password: FIXTURE_CLIENT.password } })).http).toBe(200);
    expect(await capture({ name: "loginToken", path: "/session" })).toEqual(expect.objectContaining({ status: "OK", name: "loginToken", sealed: true }));
    expect(await capture({ name: "recovery", path: "/recovery" })).toMatchObject({ sealed: true });
    expect(await capture({ name: "who", path: "/user", type: "id" })).toMatchObject({ status: "OK", name: "who", value: "ann" });
    expect(await capture({ name: "nothing", path: "/nope" })).toMatchObject({ status: "FAILED", error: "not found" });
    expect(await capture({ name: "who2", path: "/user", header: "x" })).toMatchObject({ code: "BAD_REQUEST" });

    const token = app.vault.sealedValue(run, "loginToken")!;
    expect(token.split(".")).toHaveLength(3);
    expect(isSecretRegistered(token)).toBe(true);

    const asAuth = await req({ operation: "getMe", auth: { var: "loginToken", apply: "bearer" } });
    expect(asAuth).toMatchObject({ status: "OK", http: 200, body: { sub: "bearer-user" } });
    expect(fx.seen.at(-1)!.headers.authorization).toBe(`Bearer ${token}`);
    const asVar = await req({ operation: "echo", headers: { "X-Session": { var: "loginToken" } } });
    expect(fx.seen.at(-1)!.headers["x-session"]).toBe(token);
    expect(await req({ operation: "getMe", auth: { var: "loginToken", apply: "header" } })).toMatchObject({ code: "BAD_REQUEST" });

    const vars = await c.call("test_run_read", { run, what: "variables" });
    expect(vars).toMatchObject({ variables: { who: "ann" }, sealed: ["loginToken", "recovery"] });
    const all = JSON.stringify([asAuth, asVar, vars, app.runs.store.events(run)]);
    expect(all).not.toContain(token);
    expect(all).not.toContain("rc-FIXTURE-RECOVERY-1");
    for (const f of fs.readdirSync(path.join(app.runs.store.runDir(run), "api"))) {
      const t = fs.readFileSync(path.join(app.runs.store.runDir(run), "api", f), "utf8");
      expect(t).not.toContain(token);
      expect(t).not.toContain("rc-FIXTURE-RECOVERY-1");
    }
    const ev = app.runs.store.events(run).filter((e) => e.tool === "api_request" && e.type !== "assertion").at(-2)!;
    expect((ev.data?.intent as { args?: unknown }).args).toMatchObject({ auth: { var: "loginToken", apply: "bearer" } });
  });

  it("a non-sealed capture cannot take a sealed name; the sealed values go at stop", async () => {
    await req({ operation: "login", body: { user: FIXTURE_CLIENT.user, password: FIXTURE_CLIENT.password } });
    expect(await capture({ name: "loginToken", path: "/user" })).toMatchObject({ status: "FAILED", error: "loginToken is a sealed variable; use another name" });
    const token = app.vault.sealedValue(run, "loginToken")!;
    app.runs.control(run, "stop");
    expect(app.vault.isSealed(run, "loginToken")).toBe(false);
    expect(isSecretRegistered(token)).toBe(false);
  });
});

describe("sealed variables in the browser", () => {
  let app: App;
  let c: TestClient;
  let fx: Awaited<ReturnType<typeof startFixtureServer>>;
  const s = { sessionId: "default" };
  const jwt = `${fixtureJwt({ sub: "page-user", n: "x".repeat(20) })}c2lnbmF0dXJlLXBhcnQ`;
  beforeAll(async () => {
    fx = await startFixtureServer();
    app = await startTestApp();
    c = await connectClient(app);
    await c.call("browser_open", { ...s, profileId: "default", url: `${fx.url}form.html?t=${jwt}` });
  });
  afterAll(async () => {
    await c.close();
    await app.shutdown();
    await fx.close();
    clearSecretValues();
  });

  it("browser_capture of a token seals it; it cannot be typed into a page", async () => {
    const r = await c.call("browser_capture", { ...s, name: "pageToken", source: "url", pattern: "t=([^&]+)" });
    expect(r).toMatchObject({ status: "OK", name: "pageToken", sealed: true });
    expect(JSON.stringify(r)).not.toContain(jwt);
    expect(app.vault.sealedValue(c.run, "pageToken")).toBe(jwt);
    expect(JSON.stringify(app.runs.store.events(c.run))).not.toContain(jwt);
    const fill = await c.call("browser_fill", { ...s, target: { label: "Name" }, value: "x", input: { kind: "var", name: "pageToken" } });
    expect(fill).toMatchObject({ status: "BLOCKED", code: "SEALED_VARIABLE" });
  });
});
