import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { clearSecretValues } from "../../src/server/security/index.js";
import { connectClient, startTestApp, type TestClient } from "../helpers/app.js";
import { FIXTURE_CLIENT, startApiFixture, type ApiFixture } from "../helpers/apiFixture.js";
import { testConfig } from "../helpers/config.js";

const FIXTURES = path.resolve(import.meta.dirname, "../fixtures/api");
const ENV = { BT_AV_KEY: FIXTURE_CLIENT.apiKey, BT_AV_SECRET: "sv-AGENT-SECRET-VALUE-42" };

/** Plan 004 §6.5: values the agent sends — redacted in the record, scrubbed from the echo. */
describe("API requests: values the agent sends", () => {
  let app: App;
  let c: TestClient;
  let fx: ApiFixture;
  let run: string;
  const req = (args: Record<string, unknown>) => c.call("api_request", { run, spec: "fixture-api", server: fx.origin, ...args });
  const last = () => app.runs.store.events(run).filter((e) => e.tool === "api_request" && e.type !== "assertion").pop()!;
  const evidence = (e = last()) => fs.readFileSync(path.join(app.runs.store.runDir(run), e.evidence![0]!), "utf8");

  beforeAll(async () => {
    Object.assign(process.env, ENV);
    fx = await startApiFixture();
    const config = testConfig({ secretEnv: Object.keys(ENV), policy: { allowedDomains: ["127.0.0.1"] }, api: { tokenUrls: [] } });
    fs.cpSync(FIXTURES, path.join(config.baseDir, "specs"), { recursive: true });
    app = await startTestApp(config);
    c = await connectClient(app, { run: false });
    run = (await c.call("test_run_start", { name: "Agent values", suite: "API", mode: "autonomous" })).run;
    await c.call("api_spec_load", { run, source: "specs/fixture-api.yaml" });
    app.auths.store.put({ origin: fx.origin, way: "env", name: "key", schemes: ["apiKeyAuth"], env: { kind: "apiKey", var: "BT_AV_KEY" } });
  });
  afterAll(async () => {
    await c.close();
    await app.shutdown();
    await fx.close();
    for (const k of Object.keys(ENV)) delete process.env[k];
    clearSecretValues();
  });

  it("a value in a field marked by the schema or named as sensitive is redacted and scrubbed from the echo", async () => {
    const r = await req({ operation: "echoPost", body: { pin: "4821-77", note: "hello", client_secret: "cs-literal-998877" }, expect: [{ check: "equals", path: "/body/note", expected: "x" }] });
    expect(r).toMatchObject({ status: "FAILED", http: 200 });
    const out = JSON.stringify(r);
    expect(out).not.toContain("4821-77");
    expect(out).not.toContain("cs-literal-998877");
    expect(out).toContain("hello");
    expect(fx.seen.at(-1)!.body).toContain("4821-77");
    const e = last();
    expect((e.data?.intent as { args?: unknown } | undefined)?.args).toMatchObject({ redacted: true, body: { pin: "[REDACTED]", note: "hello", client_secret: "[REDACTED]" } });
    const rec = JSON.stringify(e) + evidence(e);
    expect(rec).not.toContain("4821-77");
    expect(rec).not.toContain("cs-literal-998877");
  });

  it("the echo scrub is for that request only", async () => {
    const r = await req({ operation: "echo", query: { q: "4821-77" } });
    expect(JSON.stringify(r)).toContain("4821-77");
  });

  it("{secret} is put in by the server; the record keeps the marker", async () => {
    const r = await req({ operation: "echoPost", body: { note: { secret: "BT_AV_SECRET" } } });
    expect(r.status).toBe("OK");
    expect(fx.seen.at(-1)!.body).toContain(ENV.BT_AV_SECRET);
    expect(JSON.stringify(r)).not.toContain(ENV.BT_AV_SECRET);
    expect(JSON.stringify(r)).not.toContain(Buffer.from(ENV.BT_AV_SECRET).toString("base64"));
    const e = last();
    expect((e.data?.intent as { args?: unknown } | undefined)?.args).toMatchObject({ body: { note: { secret: "BT_AV_SECRET" } } });
    expect(JSON.stringify(e) + evidence(e)).not.toContain(ENV.BT_AV_SECRET);
    expect(await req({ operation: "echo", headers: { "X-T": { secret: "PATH" } } })).toMatchObject({ status: "BLOCKED", code: "SECRET_NOT_ALLOWED" });
    expect(await req({ operation: "echo", headers: { "X-T": { foo: "bar" } } })).toMatchObject({ status: "ERROR", code: "BAD_REQUEST" });
    expect(await req({ operation: "echo", query: { q: { secret: "lower" } } })).toMatchObject({ status: "ERROR", code: "BAD_REQUEST" });
  });

  it("{credential} sends the auth's value without showing it", async () => {
    const r = await req({ operation: "echo", headers: { "X-Other": { credential: "key" } } });
    expect(r.status).toBe("OK");
    expect(fx.seen.at(-1)!.headers["x-other"]).toBe(FIXTURE_CLIENT.apiKey);
    expect(JSON.stringify(r)).not.toContain(FIXTURE_CLIENT.apiKey);
    expect(JSON.stringify(last()) + evidence()).not.toContain(FIXTURE_CLIENT.apiKey);
    expect(await req({ operation: "echo", headers: { "X-Other": { credential: "nope" } } })).toMatchObject({ code: "UNKNOWN_AUTH" });
  });

  it("credential headers need authProbe; with it the auth is not applied and the value is redacted", async () => {
    expect(await req({ operation: "getMe", headers: { Authorization: "Bearer wrong-probe-token" } })).toMatchObject({ status: "BLOCKED", code: "CREDENTIAL_HEADER" });
    expect(await req({ operation: "getMe", headers: { "X-Api-Key": "bad-probe-key-1" } })).toMatchObject({ status: "BLOCKED", code: "CREDENTIAL_HEADER" });
    const r = await req({ operation: "getMe", auth: "key", authProbe: true, headers: { "X-Api-Key": "bad-probe-key-1" }, expect: [{ check: "status", expected: 401 }] });
    expect(r).toMatchObject({ status: "OK", http: 401 });
    expect(fx.seen.at(-1)!.headers["x-api-key"]).toBe("bad-probe-key-1");
    const e = last();
    expect((e.data?.intent as { args?: unknown } | undefined)?.args).toMatchObject({ authProbe: true, redacted: true, headers: { "X-Api-Key": "[REDACTED]" } });
    expect(JSON.stringify(e) + evidence(e)).not.toContain("bad-probe-key-1");
    const echo = await req({ operation: "echo", authProbe: true, headers: { Authorization: "Bearer probe-echo-777" } });
    expect(JSON.stringify(echo)).not.toContain("probe-echo-777");
  });
});
