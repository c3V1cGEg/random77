import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { App } from "../../src/server/app.js";
import { execute, type ToolDeps } from "../../src/server/mcp/tools/runtime.js";
import { startTestApp } from "../helpers/app.js";

describe("API channel in execute()", () => {
  let app: App;
  let run: string;
  let deps: ToolDeps;
  const api = (kind: "mutation" | "observation", fn: () => Promise<number> = async () => 201, timeoutMs?: number) =>
    execute(deps, { tool: "api_request", kind, runId: run, channel: { kind: "api", clientId: "default" }, ...(timeoutMs ? { timeoutMs } : {}), run: fn, ok: (v) => ({ http: v }) });

  beforeAll(async () => {
    app = await startTestApp();
    run = app.runs.create({ name: "API", suiteName: "API", mode: "interactive" }).id;
    await app.runs.attach(run, "client-1");
    deps = { app, clientSessionId: () => "client-1" };
  });
  afterAll(async () => {
    await app.shutdown();
  });

  it("goes through the gate: observation before approval, mutation only after", async () => {
    const watch = vi.spyOn(app.dialogs, "watch");
    expect(await api("observation")).toMatchObject({ status: "OK", http: 201 });
    expect(await api("mutation")).toMatchObject({ status: "BLOCKED", reason: "PLAN_NOT_APPROVED" });
    app.runs.submitPlan(run, "# Plan\n- TC-01 create", [{ id: "TC-01", title: "Create" }]);
    app.runs.decidePlan(run, "approve", 1);
    expect(await api("mutation")).toMatchObject({ status: "OK", http: 201 });
    expect(watch).not.toHaveBeenCalled();
    watch.mockRestore();
  });

  it("blocks while paused and makes a timed-out mutation UNCERTAIN with a reconcile", async () => {
    app.runs.control(run, "pause");
    expect(await api("observation")).toMatchObject({ status: "BLOCKED", reason: "PAUSED" });
    app.runs.control(run, "resume");
    const slow = () => new Promise<number>((r) => setTimeout(() => r(201), 600));
    const r = await api("mutation", slow, 100);
    expect(r.status).toBe("UNCERTAIN");
    expect(r.hint).toContain("GET");
    expect(await api("mutation")).toMatchObject({ status: "BLOCKED", reason: "RECONCILE_REQUIRED" });
    expect((await api("observation", slow, 100)).status).toBe("TIMEOUT");
  });
});
