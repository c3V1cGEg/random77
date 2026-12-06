import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import type { AppConfig } from "../../src/server/config/index.js";
import { connectClient, startTestApp, type TestClient } from "../helpers/app.js";
import { startApiFixture, type ApiFixture } from "../helpers/apiFixture.js";
import { testConfig } from "../helpers/config.js";

const FIXTURES = path.resolve(import.meta.dirname, "../fixtures/api");
const waitFor = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("condition not met");
    await new Promise((r) => setTimeout(r, 10));
  }
};

/** Plan 004 §5.6: each row of the run control table, for API requests. */
describe("run control for API requests", () => {
  let config: AppConfig;
  let app: App;
  let c: TestClient;
  let fx: ApiFixture;
  let run: string;
  const req = (args: Record<string, unknown>) => c.call("api_request", { run, spec: "fixture-api", server: fx.origin, ...args });
  const create = () => req({ operation: "createOrder", body: { item: "pen", quantity: 1 } });
  const gate = () => app.runs.gate(run).snapshot();

  beforeAll(async () => {
    fx = await startApiFixture();
    config = testConfig({ timeouts: { apiRequestMs: 5000 } });
    fs.cpSync(FIXTURES, path.join(config.baseDir, "specs"), { recursive: true });
    app = await startTestApp(config);
    c = await connectClient(app, { run: false });
    run = (await c.call("test_run_start", { name: "API control", suite: "API", mode: "interactive" })).run;
    await c.call("api_spec_load", { run, source: "specs/fixture-api.yaml" });
    await c.call("test_run_event", { run, type: "plan", plan: "# Plan\n- TC-01 orders", cases: [{ id: "TC-01", title: "Orders" }] });
    app.runs.decidePlan(run, "approve", 1);
  });
  afterAll(async () => {
    await c.close();
    await app.shutdown();
    await fx.close();
  });

  it("pause lets a sent request settle (PAUSE_REQUESTED → PAUSED) and blocks the next one", async () => {
    const slow = req({ method: "POST", path: "/slow", query: { ms: 600 } });
    await waitFor(() => gate().inFlight > 0);
    expect(app.runs.store.get(run).inFlight).toHaveLength(1);
    app.runs.control(run, "pause");
    expect(gate().control).toBe("PAUSE_REQUESTED");
    const next = await req({ operation: "listOrders" });
    expect(next.status).toBe("BLOCKED");
    expect(["PAUSE_REQUESTED", "PAUSED"]).toContain(next.reason);
    expect(await slow).toMatchObject({ status: "OK", http: 200 });
    expect(gate().control).toBe("PAUSED");
    expect(app.runs.store.get(run).inFlight).toEqual([]);
    expect(await req({ operation: "listOrders" })).toMatchObject({ status: "BLOCKED", reason: "PAUSED" });
    app.runs.control(run, "resume");
    expect((await req({ operation: "listOrders" })).status).toBe("OK");
  });

  it("step mode allows one request per permit, with its redirects", async () => {
    app.runs.control(run, "step_mode_on");
    expect(await req({ operation: "listOrders" })).toMatchObject({ status: "BLOCKED", reason: "PAUSED" });
    app.runs.control(run, "step");
    const n = fx.seen.length;
    const r = await req({ method: "GET", path: "/redirect", query: { to: "/echo", code: 302 } });
    expect(r).toMatchObject({ status: "OK", http: 200, redirects: [{ status: 302 }] });
    expect(fx.seen.length).toBe(n + 2);
    expect(await req({ operation: "listOrders" })).toMatchObject({ status: "BLOCKED", reason: "PAUSED" });
    app.runs.control(run, "step_mode_off");
    app.runs.control(run, "resume");
    expect((await req({ operation: "listOrders" })).status).toBe("OK");
  });

  it("human instructions and a revised plan block mutations; observations go on", async () => {
    const ins = app.runs.addInstruction(run, "use quantity 3");
    expect(await create()).toMatchObject({ status: "BLOCKED", reason: "INSTRUCTIONS_PENDING" });
    app.runs.deliverPending(run);
    app.runs.acknowledge(run, [ins.id], "will do");
    expect((await create()).status).toBe("OK");

    await c.call("test_run_event", { run, type: "plan", plan: "# Plan\n- TC-01 orders\n- TC-02 delete", cases: [{ id: "TC-01", title: "Orders" }, { id: "TC-02", title: "Delete" }] });
    expect(gate().control).toBe("REPLAN_REQUIRED");
    expect(await create()).toMatchObject({ status: "BLOCKED", reason: "REPLAN_REQUIRED" });
    expect((await req({ operation: "listOrders" })).status).toBe("OK");
    app.runs.decidePlan(run, "approve", 2);
    app.runs.control(run, "resume");
    expect((await create()).status).toBe("OK");
  });

  it("stop is terminal: a sent request settles and is recorded, no new request starts", async () => {
    const slow = req({ method: "POST", path: "/slow", query: { ms: 400 } });
    await waitFor(() => gate().inFlight > 0);
    app.runs.control(run, "stop");
    expect(await slow).toMatchObject({ status: "OK", http: 200 });
    expect(app.runs.store.events(run).some((e) => e.tool === "api_request" && e.summary.startsWith("POST /slow → 200"))).toBe(true);
    expect(await req({ operation: "listOrders" })).toMatchObject({ status: "BLOCKED", reason: "STOPPED" });
    expect(await create()).toMatchObject({ status: "BLOCKED", reason: "STOPPED" });
  });

  it("a mutation request with the in-flight mark is UNCERTAIN after a restart", async () => {
    const run2 = (await c.call("test_run_start", { name: "API restart", suite: "API", mode: "autonomous" })).run;
    app.runs.markInFlight(run2, "op_lost", "api_request", "POST /orders");
    await c.close();
    await app.shutdown();
    app = await startTestApp(config);
    c = await connectClient(app, { run: false });
    const rec = app.runs.store.get(run2);
    expect(rec).toMatchObject({ lifecycle: "interrupted", inFlight: [], reconcileRequired: true, uncertain: [{ operationId: "op_lost", tool: "api_request" }] });
    expect(app.runs.store.events(run2).some((e) => e.status === "UNCERTAIN" && /restart interrupted 1 sent request/.test(e.summary))).toBe(true);
  });
});
