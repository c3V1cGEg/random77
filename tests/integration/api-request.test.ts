import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { connectClient, startTestApp, type TestClient } from "../helpers/app.js";
import { startApiFixture, type ApiFixture } from "../helpers/apiFixture.js";
import { testConfig } from "../helpers/config.js";

const FIXTURES = path.resolve(import.meta.dirname, "../fixtures/api");

describe("api_request", () => {
  let app: App;
  let c: TestClient;
  let fx: ApiFixture;
  let run: string;
  const req = (args: Record<string, unknown>) => c.call("api_request", { run, spec: "fixture-api", server: fx.origin, ...args });

  beforeAll(async () => {
    fx = await startApiFixture();
    const config = testConfig({ timeouts: { apiRequestMs: 500 } });
    fs.cpSync(FIXTURES, path.join(config.baseDir, "specs"), { recursive: true });
    app = await startTestApp(config);
    c = await connectClient(app, { run: false });
    run = (await c.call("test_run_start", { name: "API", suite: "API", mode: "interactive" })).run;
    expect((await c.call("api_spec_load", { run, source: "specs/fixture-api.yaml" })).spec.id).toBe("fixture-api");
  });
  afterAll(async () => {
    await c.close();
    await app.shutdown();
    await fx.close();
  });

  it("observes before plan approval and blocks a mutation until the plan is approved", async () => {
    const list = await req({ operation: "listOrders", expect: [{ check: "status", expected: 200 }, { check: "schema" }] });
    expect(list).toMatchObject({ status: "OK", http: 200, operation: "listOrders", schema: "valid", body: [], checks: [{ check: "status", passed: true }, { check: "schema", passed: true }] });
    const n = fx.seen.length;
    expect(await req({ operation: "createOrder", body: { item: "pen", quantity: 1 } })).toMatchObject({ status: "BLOCKED", reason: "PLAN_NOT_APPROVED" });
    expect(fx.seen.length).toBe(n);
    await c.call("test_run_event", { run, type: "plan", plan: "# Plan\n- TC-01 orders", cases: [{ id: "TC-01", title: "Orders" }] });
    app.runs.decidePlan(run, "approve", 1);
  });

  it("sends a spec operation, checks the response schema, and keeps credentials out of the result", async () => {
    const r = await req({ operation: "createOrder", body: { item: "pen", quantity: 2, access_token: "tok-SECRET-123456" }, expect: [{ check: "status", expected: "2xx" }, { check: "schema" }, { check: "equals", path: "/access_token", expected: "tok-SECRET-123456" }] });
    expect(r).toMatchObject({ status: "OK", http: 201, schema: "valid", headers: { location: "/orders/ORD-1001", "content-type": "application/json" } });
    expect(r.body).toMatchObject({ id: "ORD-1001", item: "pen", access_token: "[REDACTED]" });
    expect(r.credentials).toEqual(["body.access_token"]);
    expect(r.checks[2]).toEqual({ check: "equals", path: "/access_token", passed: true, sensitive: true });
    expect(JSON.stringify(r)).not.toContain("SECRET");

    const one = await req({ operation: "getOrder", pathParams: { id: "ORD-1001" }, select: ["/item", "quantity"] });
    expect(one.body).toEqual({ "/item": "pen", quantity: 2 });
  });

  it("reports request and response schema violations and undocumented statuses; failed checks make the result FAILED", async () => {
    const bad = await req({ operation: "createOrder", body: { item: 5 } });
    expect(bad.status).toBe("OK");
    expect(bad.requestSchema).toEqual(expect.arrayContaining([{ path: "", message: "must have required property 'quantity'" }, { path: "/item", message: "must be string" }]));
    expect(Array.isArray(bad.schema)).toBe(true);
    const missing = await req({ operation: "getOrder", pathParams: { id: "NOPE" }, expect: [{ check: "status", expected: 200 }] });
    expect(missing).toMatchObject({ status: "FAILED", http: 404, schema: "undocumented-status", checks: [{ check: "status", passed: false, expected: 200, actual: 404 }] });
    const raw = await req({ method: "GET", path: "/status/{code}", pathParams: { code: 418 } });
    expect(raw).toMatchObject({ status: "OK", http: 418, undocumented: true, schema: "no-schema" });
  });

  it("refuses credential headers and URLs outside the policy, and resolves run variables", async () => {
    expect(await req({ operation: "echo", headers: { Authorization: "Bearer x" } })).toMatchObject({ status: "BLOCKED", code: "CREDENTIAL_HEADER" });
    expect(await req({ operation: "echo", server: "https://evil.example" })).toMatchObject({ status: "BLOCKED", reason: "POLICY" });
    expect((await req({ operation: "echo", query: { a: { var: "nope" } } })).code).toBe("UNKNOWN_VARIABLE");
    app.runs.event(run, { type: "capture", actor: "agent", status: "OK", summary: "captured orderId", data: { capture: { name: "orderId", value: "ORD-1001" } } });
    const r = await req({ operation: "getOrder", pathParams: { id: { var: "orderId" } }, expect: [{ check: "equals", path: "id", expected: "ORD-1001" }] });
    expect(r).toMatchObject({ status: "OK", http: 200, checks: [{ passed: true }] });
  });

  it("keeps the result small for a large response", async () => {
    for (let i = 0; i < 24; i++) await req({ operation: "createOrder", body: { item: `item ${i}`, quantity: 1 } });
    const r = await req({ operation: "listOrders" });
    expect(r.body).toHaveLength(11);
    expect(r.body[10]).toMatch(/more$/);
    expect(JSON.stringify(r).length).toBeLessThan(3000);
  });

  it("blocks while paused, and a timed-out mutation is UNCERTAIN until reconciled", async () => {
    app.runs.control(run, "pause");
    expect(await req({ operation: "listOrders" })).toMatchObject({ status: "BLOCKED", reason: "PAUSED" });
    app.runs.control(run, "resume");
    expect(await req({ method: "GET", path: "/slow", query: { ms: 1500 } })).toMatchObject({ status: "TIMEOUT" });
    const u = await req({ method: "POST", path: "/slow", query: { ms: 1500 } });
    expect(u).toMatchObject({ status: "UNCERTAIN", code: "TIMEOUT" });
    expect(await req({ operation: "createOrder", body: { item: "x", quantity: 1 } })).toMatchObject({ status: "BLOCKED", reason: "RECONCILE_REQUIRED" });
    expect((await req({ operation: "listOrders" })).status).toBe("OK");
    await c.call("test_run_event", { run, type: "reconcile", summary: "the slow request did not create an order" });
    expect((await req({ operation: "createOrder", body: { item: "y", quantity: 1 } })).status).toBe("OK");
  });
});
