import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { connectClient, startTestApp } from "../helpers/app.js";
import { testConfig } from "../helpers/config.js";
import { startFixtureServer } from "../helpers/fixtureServer.js";

describe("replay cleanup and collisions", () => {
  let app: App;
  let fx: Awaited<ReturnType<typeof startFixtureServer>>;
  let suiteId: string;

  beforeAll(async () => {
    fx = await startFixtureServer();
    app = await startTestApp(testConfig({ timeouts: { actionMs: 1500, operationMs: 3000 } }));
    const c = await connectClient(app);
    suiteId = app.runs.store.get(c.run).suiteId;
    await c.call("test_run_finish", { run: c.run });
    await c.close();
  });
  afterAll(async () => {
    await app.shutdown();
    await fx.close();
  });

  const orders = () => ({ literal: `${fx.url}orders.html` });
  const doc = (captureText: string, cleanup: unknown[], policy = "required") => ({
    schemaVersion: 1,
    title: "Cleanup of owned data",
    environment: { origins: [fx.url.replace(/\/$/, "")] },
    roles: [{ id: "main", profileId: "default" }],
    variables: [{ name: "orderId", type: "id", owned: true }],
    cases: [
      {
        id: "TC-01",
        title: "Create (capture) an order",
        steps: [
          { id: "s1", op: "navigate", url: orders() },
          { id: "s2", op: "capture", name: "orderId", source: "text", target: { role: "cell", name: captureText, exact: true }, type: "id" },
        ],
      },
    ],
    cleanup: { policy, steps: cleanup },
  });
  const approveOwned = () => [
    { id: "c1", op: "navigate", url: orders() },
    { id: "c2", op: "click", target: { role: "button", name: "Approve", within: { role: "row", hasText: { var: "orderId" } } } },
  ];

  it("refuses cleanup steps that change data the run did not create", () => {
    const bad = app.scenarios.create(suiteId, { doc: doc("ORD-22", [{ id: "c1", op: "navigate", url: orders() }, { id: "c2", op: "click", target: { role: "button", name: "Approve" } }]), createdBy: "lead" });
    expect(bad.revision.gaps.map((g) => [g.path, g.code])).toContainEqual(["cleanup.steps.1", "CLEANUP_NOT_OWNED"]);
    expect(() => app.scenarios.approve(bad.meta.id, 1, "lead")).toThrow();
    expect(app.scenarios.create(suiteId, { doc: doc("ORD-22", approveOwned()), createdBy: "lead" }).revision.gaps).toEqual([]);
  });

  it("cleans up only the record the run created and records each step", async () => {
    const r = app.scenarios.create(suiteId, { doc: doc("ORD-22", approveOwned()), createdBy: "lead" });
    expect(r.revision.gaps).toEqual([]);
    app.scenarios.approve(r.meta.id, 1, "lead");
    const h = await app.replays.start({ scenarioId: r.meta.id });
    const rec = await h.done;
    expect(rec.cases.map((c) => c.result)).toEqual(["PASS"]);
    expect(rec.outcome).toMatch(/cleanup \(required\): 2 step\(s\) done/);
    const cl = app.runs.store.events(h.runId, { types: ["cleanup"] });
    expect(cl.map((e) => e.status)).toEqual(["done", "done"]);
    expect(cl[1]).toMatchObject({ stepId: "c2", data: { owned: { orderId: "ORD-22" } } });
    expect(cl[1]!.summary).toContain("orderId=ORD-22");
  });

  it("skips cleanup of data the run did not create", async () => {
    const r = app.scenarios.create(suiteId, { doc: doc("ORD-99", approveOwned(), "best_effort"), createdBy: "lead" });
    app.scenarios.approve(r.meta.id, 1, "lead");
    const h = await app.replays.start({ scenarioId: r.meta.id });
    const rec = await h.done;
    expect(rec.cases[0]!.result).not.toBe("PASS");
    const cl = app.runs.store.events(h.runId, { types: ["cleanup"] });
    expect(cl.map((e) => [e.stepId, e.status])).toEqual([
      ["c1", "done"],
      ["c2", "skipped"],
    ]);
    expect(cl[1]!.summary).toMatch(/the run did not create orderId/);
    expect(app.runs.store.events(h.runId).some((e) => e.tool === "browser_click")).toBe(false);
    expect(rec.outcome).toMatch(/1 not done/);
  });

  it("never repeats a value an earlier replay of the scenario generated, unless reproducing", async () => {
    const d = {
      schemaVersion: 1,
      title: "Generated names",
      environment: { origins: [fx.url.replace(/\/$/, "")] },
      roles: [{ id: "main", profileId: "default" }],
      cases: [{ id: "TC-01", title: "Fill", steps: [{ id: "s1", op: "navigate", url: { literal: `${fx.url}form.html` } }, { id: "s2", op: "fill", target: { label: "Amount" }, value: { generate: { kind: "number", min: 1, max: 3 } } }] }],
    };
    const r = app.scenarios.create(suiteId, { doc: d, createdBy: "lead" });
    app.scenarios.approve(r.meta.id, 1, "lead");
    const values: string[] = [];
    let first: { seed: string; clock: string } | undefined;
    for (let i = 0; i < 3; i++) {
      const rec = await (await app.replays.start({ scenarioId: r.meta.id })).done;
      expect(rec.cases[0]!.result).toBe("PASS");
      values.push(rec.replay!.data!.values[0]!.value);
      first ??= { seed: rec.replay!.data!.seed, clock: rec.replay!.data!.clock };
    }
    expect(new Set(values).size).toBe(3);
    // The range is exhausted: the next fresh replay blocks instead of reusing a value.
    const rec4 = await (await app.replays.start({ scenarioId: r.meta.id })).done;
    expect(rec4.cases[0]!.result).toBe("BLOCKED");
    expect(rec4.cases[0]!.note).toMatch(/no unique number value/);
    // A deliberate reproduction uses the recorded value again.
    const again = await (await app.replays.start({ scenarioId: r.meta.id, data: first })).done;
    expect(again.replay!.data!.values[0]!.value).toBe(values[0]);
  });
});
