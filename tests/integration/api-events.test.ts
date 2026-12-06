import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { connectClient, startTestApp, type TestClient } from "../helpers/app.js";
import { startApiFixture, type ApiFixture } from "../helpers/apiFixture.js";
import { testConfig } from "../helpers/config.js";

const FIXTURES = path.resolve(import.meta.dirname, "../fixtures/api");

/** Plan 004 §8.2: event data, assertion events and the redacted evidence file of each request. */
describe("API events and evidence", () => {
  let app: App;
  let c: TestClient;
  let fx: ApiFixture;
  let run: string;
  const req = (args: Record<string, unknown>) => c.call("api_request", { run, spec: "fixture-api", server: fx.origin, ...args });
  const events = () => app.runs.store.events(run);

  beforeAll(async () => {
    fx = await startApiFixture();
    const config = testConfig();
    fs.cpSync(FIXTURES, path.join(config.baseDir, "specs"), { recursive: true });
    app = await startTestApp(config);
    c = await connectClient(app, { run: false });
    run = (await c.call("test_run_start", { name: "API events", suite: "API", mode: "autonomous" })).run;
    await c.call("api_spec_load", { run, source: "specs/fixture-api.yaml" });
    await c.call("test_run_event", { run, type: "plan", plan: "# Plan\n- TC-01 orders", cases: [{ id: "TC-01", title: "Orders" }] });
    await c.call("test_run_event", { run, type: "case_start", caseId: "TC-01" });
  });
  afterAll(async () => {
    await c.close();
    await app.shutdown();
    await fx.close();
  });

  it("records an action with data.http and data.intent, one assertion event per expect, and masked evidence", async () => {
    const r = await req({
      operation: "createOrder",
      body: { item: "pen", quantity: 2, access_token: "tok-SECRET-123456" },
      expect: [{ check: "status", expected: 201 }, { check: "equals", path: "access_token", expected: "tok-SECRET-123456" }, { check: "equals", path: "item", expected: "book" }],
    });
    expect(r).toMatchObject({ status: "FAILED", http: 201 });
    const all = events();
    const i = all.findIndex((e) => e.tool === "api_request" && e.type === "action");
    const action = all[i]!;
    expect(action).toMatchObject({ caseId: "TC-01", status: "FAILED", summary: expect.stringMatching(/^POST \/orders → 201 · \d+ ms · 2\/3 checks \(failed: item equals\)$/) });
    expect(action.data).toMatchObject({
      http: { specId: "fixture-api", operationId: "createOrder", method: "POST", pathTemplate: "/orders", path: "/orders", status: 201, schema: "valid" },
      intent: { v: 1, tool: "api_request", args: { spec: "fixture-api", operationId: "createOrder", method: "POST", path: "/orders", body: { item: "pen", quantity: 2, access_token: "[REDACTED]" } } },
    });
    const asserts = all.slice(i + 1, i + 4);
    expect(asserts.map((e) => [e.type, e.status, e.operationId === action.operationId, e.caseId])).toEqual([
      ["assertion", "PASSED", true, "TC-01"],
      ["assertion", "PASSED", true, "TC-01"],
      ["assertion", "FAILED", true, "TC-01"],
    ]);
    expect(asserts[1]!.data).toEqual({ check: { check: "equals", path: "access_token", expected: "[REDACTED]" }, sensitive: true });
    expect(asserts[2]).toMatchObject({ expected: "book", actual: "pen" });

    expect(action.evidence).toEqual([expect.stringMatching(/^api\/\d{4}-createOrder\.json$/)]);
    expect(action.evidence![0]).toBe(`api/${String(action.seq).padStart(4, "0")}-createOrder.json`);
    const file = path.join(app.runs.store.runDir(run), action.evidence![0]!);
    const ev = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(ev).toMatchObject({
      request: { method: "POST", url: `${fx.origin}/orders`, headers: { "content-type": "application/json" }, body: { item: "pen", access_token: "[REDACTED]" } },
      response: { status: 201, headers: { location: "/orders/ORD-1001" }, body: { id: "ORD-1001", access_token: "[REDACTED]" } },
      spec: { id: "fixture-api", operationId: "createOrder" },
    });
    expect(JSON.stringify(events())).not.toContain("SECRET");

    const res = await fetch(`${app.url}api/runs/${run}/files/${action.evidence![0]}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await res.text()).not.toContain("SECRET");
  });

  it("masks credential-like headers and query values in the evidence and the result", async () => {
    const r = await req({ operation: "echo", headers: { "X-Api-Key": "k-SECRET-987654", "X-Trace": "t1" }, query: { api_key: "q-SECRET-1", page: 2 } });
    expect(r.status).toBe("OK");
    expect(JSON.stringify(r)).not.toContain("SECRET");
    const action = events().filter((e) => e.tool === "api_request").at(-1)!;
    expect(action).toMatchObject({ type: "observation", data: { http: { path: "/echo?…" } } });
    const text = fs.readFileSync(path.join(app.runs.store.runDir(run), action.evidence![0]!), "utf8");
    expect(text).not.toContain("SECRET");
    const ev = JSON.parse(text);
    expect(ev.request).toMatchObject({ url: `${fx.origin}/echo?api_key=••••&page=2`, headers: { "X-Api-Key": "••••", "X-Trace": "t1" } });
  });

  it("records the spec revisions the run uses in run.json", () => {
    const rec = JSON.parse(fs.readFileSync(path.join(app.runs.store.runDir(run), "run.json"), "utf8"));
    expect(rec.apiSpecs).toEqual([expect.objectContaining({ id: "fixture-api", revision: expect.any(String), version: "2.0.0", sha256: expect.any(String) })]);
  });
});
